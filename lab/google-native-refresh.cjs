'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { rmSync } = require('node:fs');
const fs = require('node:fs/promises');
const http2 = require('node:http2');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { verifyRenewedGoogleProfile } = require('./google-backup.cjs');
const { AICODE_SCOPE } = require('./google-oauth.cjs');
const { applyProxyEnv } = require('./proxy-config.cjs');

const FILE_STORAGE_READY = 'Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set';
const LEGACY_FILE_STORAGE_READY = 'Using file-based token storage because SSH session detected';
const PINNED_FILE_VERSIONS = new Set(['2.36.0', '2.37.0', '2.38.0', '2.39.0', '2.40.0']);
const H2C_FILE_VERSIONS = new Set(['2.41.1']);
const LEGACY_VERSIONS = new Set(['2.35.1', '2.35.2']);
const HTTPS_READY = /listening on \w+ port at (\d+) for HTTPS\b/i;
const HTTP_READY = /listening on \w+ port at (\d+) for HTTP\b/i;
function accountError(message, properties) {
  return Object.assign(new Error(message), { renewalHint: message }, properties);
}
const failure = () => accountError('Google 账号续期未完成，请稍后重试。');
const timedOut = () => accountError('Google 账号续期超时，请检查网络后重试。', { retryableRenewal: true });
const renewalDirectory = userData => path.join(userData, 'google-renewal');

function clearPreviousRenewal(userData) {
  try {
    rmSync(renewalDirectory(userData), { recursive: true, force: true });
  } catch {
    console.warn('[agy-lab] 无法清理上次中断的 Google 账号续期目录。');
  }
}

function inheritedEnvironment() {
  const allowed = /^(systemroot|windir|https_proxy|http_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name)));
}

function isolatedEnvironment(home, csrf, legacyFileMode, inherited) {
  return {
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    // 2.35 selects file storage before opening the keyring when its SSH detector sees SSH_TTY.
    ...(legacyFileMode ? { SSH_TTY: 'agy-lab-google-renewal' } : { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }),
    ANTIGRAVITY_SERVER_CSRF_TOKEN: csrf,
  };
}

function waitForIsolatedServer(child, signal, fileStorageMessage, portPattern) {
  return new Promise((resolve, reject) => {
    let port;
    let fileStorage = false;
    const abort = () => reject(failure());
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', abort);
    child.once('exit', abort);
    const onLine = line => {
      if (line.includes(fileStorageMessage)) fileStorage = true;
      const match = portPattern.exec(line);
      if (match) port = Number(match[1]);
      if (fileStorage && port) {
        signal.removeEventListener('abort', abort);
        resolve(port);
      }
    };
    // Drain both pipes for the child's lifetime. Native auth logs may contain account details.
    for (const input of [child.stdout, child.stderr]) createInterface({ input }).on('line', onLine);
  });
}

function openAccountSession(port, useH2c) {
  const host = '127.0.0.1';
  // 2.41 uses HTTP/2 on loopback and no longer ships the HTTPS certificate module.
  if (useH2c) return http2.connect(`http://${host}:${port}`);
  const { createPinnedConnection } = require('../actuator/nodeTransport');
  const { PINNED_LS_CERTS_PEM } = require('../actuator/pinnedLsCert');
  return http2.connect(`https://${host}:${port}`, {
    createConnection: () => createPinnedConnection({ host, port, pinnedCertsPem: PINNED_LS_CERTS_PEM }),
  });
}

async function nativeAccountRequest(method, useH2c, port, csrf, signal) {
  const session = openAccountSession(port, useH2c);
  try {
    const stream = session.request({
      ':method': 'POST', ':path': '/exa.language_server_pb.LanguageServerService/' + method, 'content-type': 'application/json',
      'connect-protocol-version': '1', 'x-codeium-csrf-token': csrf,
    }, { signal });
    session.on('error', error => stream.destroy(error));
    let status;
    stream.on('response', headers => { status = headers[':status']; });
    stream.end('{}');
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    if (status !== 200) throw failure();
    return JSON.parse(Buffer.concat(chunks));
  } finally {
    session.destroy();
  }
}

async function readCandidate(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw failure();
  }
}

async function stageCandidate(file, refreshToken, savedProfile) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // The native token source may reuse a near-expiry access token. Force only the staged copy to renew.
  const { writer_id: _writerId, ...profile } = savedProfile;
  const token = { ...profile.token, refresh_token: refreshToken, expiry: new Date(1).toISOString() };
  await fs.writeFile(file, JSON.stringify({ ...profile, token }), { mode: 0o600 });
}

async function stopWorker(child, closed) {
  child.stdin.end();
  const stop = setTimeout(() => child.kill('SIGKILL'), 1000);
  try { await closed; } finally { clearTimeout(stop); }
}

function renewalFailure(auth, hasFreshToken) {
  if (auth?.licenseRequired || auth?.ineligible) return accountError('目标 Google 账号没有 Antigravity 桌面权限。');
  if (auth?.verificationRequired || auth?.headlessAuthRequired) {
    return accountError('Google 要求再次验证身份，请通过「添加 Google 账号」登录这个账号。', { code: 'GOOGLE_REAUTH_REQUIRED' });
  }
  if (auth?.tosViolation) return accountError('Antigravity 限制了该账号的使用，请在主窗口查看账号状态。');
  if (auth?.projectRequired) return accountError('Antigravity 要求该账号先选择项目，请在主窗口完成设置。');
  const message = typeof auth?.uiMessage === 'string' ? auth.uiMessage : '';
  if (/\boauth2:\s*"invalid_grant"|["']?error["']?\s*[:=]\s*["']?invalid_grant\b/i.test(message)) {
    return accountError('Google 登录授权已失效，请重新登录该账号。', { code: 'GOOGLE_REAUTH_REQUIRED' });
  }
  if (/context deadline exceeded|i\/o timeout|TLS handshake timeout|Client\.Timeout exceeded/i.test(message)) {
    return timedOut();
  }
  if (/proxyconnect|dial (?:tcp|udp)|connection (?:refused|reset)|network is unreachable|no such host/i.test(message)) {
    return accountError('续期时连接失败，请检查网络后重试。', { retryableRenewal: true });
  }
  if (auth?.generalError) return accountError('Antigravity 验证该账号时返回了错误，请稍后重试。');
  return hasFreshToken
    ? accountError('Google 登录凭据已续期，但 Antigravity 未能验证该账号。')
    : accountError('Antigravity 未确认该账号已登录，Google 未返回新的有效登录凭据。');
}

function confirmedLogin(auth) {
  return auth?.hasValidAuth === true && !auth.licenseRequired && !auth.ineligible && !auth.verificationRequired &&
    !auth.headlessAuthRequired && !auth.tosViolation && !auth.projectRequired && !auth.generalError;
}

const hasFreshAccess = profile => Boolean(profile?.token?.access_token) && Date.parse(profile.token.expiry) > Date.now();
function profileEmail(profile) {
  if (typeof profile?.id_token_email === 'string' && profile.id_token_email) return profile.id_token_email;
  try {
    const payload = JSON.parse(Buffer.from(profile.id_token.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.email === 'string' && payload.email ? payload.email : undefined;
  } catch { return undefined; }
}

function verifiedNativeSession(savedProfile, stagedProfile, email) {
  if (!stagedProfile?.token?.refresh_token || typeof email !== 'string' || !email.trim()) {
    throw accountError('Antigravity 已确认登录，但未能返回可核对的账号资料。请稍后重试。');
  }
  if (email.trim().toLowerCase() !== profileEmail(savedProfile)?.toLowerCase()) {
    throw accountError('Antigravity 返回的 Google 邮箱与已保存的账号不一致，未切换。');
  }
  const { writer_id: _writerId, ...profile } = savedProfile;
  const token = { ...profile.token, refresh_token: stagedProfile.token.refresh_token };
  if (!token.expiry && token.access_token) token.expiry = stagedProfile.token.expiry;
  return { kind: 'verified-native-session', profile: { ...profile, token } };
}

function checkReportedScopes(auth) {
  // Personal logins can omit grantedScopes. A new worker has no other accounts or cached user status.
  const scopes = auth.grantedScopes;
  if (scopes != null && (!Array.isArray(scopes) || (scopes.length && !scopes.includes(AICODE_SCOPE)))) {
    throw accountError('该账号缺少 Antigravity 桌面权限，请通过「添加 Google 账号」重新授权。');
  }
}

function createNativeRenewal({ userData, executable, args, legacyFileMode = false, useH2c = false,
  requestStatus = nativeAccountRequest.bind(null, 'GetAuthStatus', useH2c),
  requestUserStatus = nativeAccountRequest.bind(null, 'GetUserStatus', useH2c),
  verifyProfile = verifyRenewedGoogleProfile, timeoutMs = 30000, resolveProxyEnv }) {
  return async (refreshToken, { savedProfile, onRotation }) => {
    const env = inheritedEnvironment();
    try {
      applyProxyEnv(env, await resolveProxyEnv?.(env));
    } catch (error) {
      throw accountError(error.message, { cause: error });
    }
    const parent = renewalDirectory(userData);
    let root;
    try {
      await fs.mkdir(parent, { recursive: true, mode: 0o700 });
      root = await fs.mkdtemp(path.join(parent, 'attempt-'));
    } catch {
      throw new Error('无法创建隔离的 Google 账号续期目录，请重启 Lab 后重试。');
    }
    const signal = AbortSignal.timeout(timeoutMs);
    let renewed;
    let status;
    let userEmail;
    let userLookupFailed = false;
    let identityMatches = false;
    const expectedEmail = profileEmail(savedProfile);
    try {
      const csrf = randomUUID();
      const unified = savedProfile?.unified === true;
      const file = path.join(root, '.agy-lab', `jetski-standalone-oauth-token${unified ? '-unified' : ''}`);
      const storageMessage = legacyFileMode ? LEGACY_FILE_STORAGE_READY : FILE_STORAGE_READY;
      const child = spawn(executable, [
        ...args, '--gemini_dir', path.join(root, 'gemini'), '--exit_on_stdin_close',
      ], { cwd: root, env: isolatedEnvironment(root, csrf, legacyFileMode, env),
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const closed = new Promise(resolve => child.once('close', resolve));
      child.stdin.on('error', () => { /* Process exit may close the liveness pipe first. */ });
      let staged = false;
      try {
        const port = await waitForIsolatedServer(child, signal, storageMessage, useH2c ? HTTP_READY : HTTPS_READY);
        if (unified) {
          await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          await fs.writeFile(path.join(root, '.agy-lab', 'agy-lab-001-unified-session'), '', { mode: 0o600 });
        }
        await stageCandidate(file, refreshToken, savedProfile);
        staged = true;
        status = await requestStatus(port, csrf, signal);
        if (confirmedLogin(status?.authResult) && !hasFreshAccess(await readCandidate(file))) {
          // GetAuthStatus returns login status, not an access token. The native client can
          // renew in memory; ask the same signed-in worker which Google user it can serve.
          checkReportedScopes(status.authResult);
          try {
            const user = await requestUserStatus(port, csrf, signal);
            userEmail = user?.userStatus?.email;
          } catch {
            if (signal.aborted) throw timedOut();
            userLookupFailed = true;
          }
        }
      } finally {
        await stopWorker(child, closed);
        if (staged) {
          renewed = await readCandidate(file);
          identityMatches = Boolean(expectedEmail && profileEmail(renewed)?.toLowerCase() === expectedEmail.toLowerCase());
          const rotated = renewed?.token?.refresh_token;
          if (identityMatches && rotated && rotated !== refreshToken) await onRotation?.(rotated);
        }
      }
    } catch (error) {
      if (signal.aborted) throw timedOut();
      if (error.renewalHint) throw error;
      throw failure();
    } finally {
      // Windows scanners can briefly hold the files. The renewed login stays valid either way, and
      // the next start removes what is left (clearPreviousRenewal).
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(error => {
        console.warn('[agy-lab] 无法清理 Google 账号续期目录，将在下次启动时重试：', error.code);
      });
    }
    if (renewed && !identityMatches) throw accountError('原生续期返回的 Google 账号与已保存账号不一致。');
    const auth = status?.authResult;
    if (!confirmedLogin(auth)) throw renewalFailure(auth, hasFreshAccess(renewed));
    if (!hasFreshAccess(renewed)) {
      if (userLookupFailed) throw accountError('Antigravity 已确认登录，但暂时无法读取账号资料，请稍后重试。');
      return verifiedNativeSession(savedProfile, renewed, userEmail);
    }
    try {
      const { writer_id: _writerId, ...profile } = await verifyProfile(renewed, expectedEmail, { signal });
      return profile;
    } catch (error) {
      if (signal.aborted) throw timedOut();
      throw error;
    }
  };
}

function refreshWithLanguageServer(refreshToken, options) {
  const { app } = require('electron');
  const ideVersion = app.getVersion();
  const legacyFileMode = LEGACY_VERSIONS.has(ideVersion);
  const useH2c = H2C_FILE_VERSIONS.has(ideVersion);
  // Start only builds whose native desktop auth client honors the file-only switch.
  if (!PINNED_FILE_VERSIONS.has(ideVersion) && !useH2c && !legacyFileMode) {
    throw new Error('当前语言服务不支持隔离续期，请重新登录目标 Google 账号。');
  }
  const { LS_BINARY } = require('../languageServer.js');
  const { baseLsArgs, LS_CLOUD_CODE_ENDPOINT } = require('../lsDefaults.js');
  const args = baseLsArgs({ ideVersion, httpsServerPort: 0, ...(useH2c && { httpServerPort: 0 }), appDataDir: 'agy-lab' });
  return createNativeRenewal({
    userData: app.getPath('userData'), executable: LS_BINARY, args, legacyFileMode, useH2c,
    resolveProxyEnv: env => require('./proxy-desktop.cjs').languageServerProxyEnv({ env, cloudEndpoint: LS_CLOUD_CODE_ENDPOINT }),
  })(refreshToken, options);
}

module.exports = { clearPreviousRenewal, createNativeRenewal, refreshWithLanguageServer };
