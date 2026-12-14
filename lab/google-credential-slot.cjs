'use strict';
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { createLinuxCredentialSlot } = require('./google-credential-slot-linux.cjs');
const { createWindowsCredentialSlot } = require('./google-credential-slot-windows.cjs');
const execFile = promisify(childProcess.execFile);
const format = /^go-keyring-base64:[A-Za-z0-9+/]+={0,2}$/;
const KEYRING_UNAVAILABLE = '系统密钥环（Secret Service）或 Python 的 libsecret 绑定不可用，暂不支持切换 Google 账号。';
const INVALID_LOGIN = '无法识别 Lab 的 Google 登录格式。';
const MISSING_IDENTITY = '当前 Google 登录记录缺少邮箱，无法确认账号。请在主窗口重新登录后再试。';

function createKeychainSlot({ service, account }) {
  function payloadOf(value) {
    if (typeof value !== 'string' || !format.test(value)) throw new Error(INVALID_LOGIN);
    return Buffer.from(value.slice('go-keyring-base64:'.length), 'base64').toString('utf8');
  }
  function valueFromPayload(payload) {
    return 'go-keyring-base64:' + Buffer.from(payload, 'utf8').toString('base64');
  }
  async function read() {
    try {
      const { stdout } = await execFile('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w']);
      return stdout.replace(/\r?\n$/, '');
    } catch (error) {
      if (error.code === 44) return undefined;
      throw new Error('无法读取钥匙串中的 Google 登录。');
    }
  }
  async function write(value) {
    if (typeof value !== 'string' || !format.test(value)) throw new Error(INVALID_LOGIN);
    const quote = value => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    if (/[\r\n]/.test(service) || /[\r\n]/.test(account)) throw new Error('无法写入钥匙串中的 Google 登录。');
    await new Promise((resolve, reject) => {
      const process = childProcess.spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'ignore', 'ignore'] });
      const fail = () => reject(new Error('无法写入钥匙串中的 Google 登录。'));
      process.on('error', fail);
      process.stdin.on('error', fail);
      process.on('close', code => code === 0 ? resolve() : fail());
      process.stdin.end(`add-generic-password -U -s ${quote(service)} -a ${quote(account)} -w ${value}\n`);
    });
    const written = await read().catch(() => { throw new Error('无法写入钥匙串中的 Google 登录。'); });
    if (written !== value) throw new Error('无法写入钥匙串中的 Google 登录。');
  }
  async function remove() {
    try {
      await execFile('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account]);
    } catch (error) {
      if (error.code !== 44) throw new Error('无法移除钥匙串中的 Google 登录。');
    }
  }
  return { read, write, remove, payloadOf, valueFromPayload };
}
function isForceFileEnv(env) {
  return ['1', 'true'].includes(String(env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || '').trim().toLowerCase());
}
function statIfPresent(file) {
  if (!file) return undefined;
  try { return fs.statSync(file); } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}
function isKeyringMarkerActive(file, ttl) {
  const stat = statIfPresent(file);
  if (!stat) return false;
  const age = Date.now() - stat.mtimeMs;
  return age >= 0 && age < ttl;
}
function readFileRaw(file) {
  try { return fs.readFileSync(file); } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}
function readFilePayload(file) {
  const text = readFileRaw(file)?.toString('utf8');
  return text?.trim() ? text : undefined;
}
function removeFile(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
function writeFileBytes(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
async function retireLoginFiles(files, action) {
  const removed = [];
  try {
    for (const file of files) {
      if (!file) continue;
      const stat = statIfPresent(file);
      if (!stat) continue;
      const bytes = readFileRaw(file);
      if (bytes === undefined) continue;
      removeFile(file);
      removed.push({ file, bytes, atime: stat.atimeMs / 1000, mtime: stat.mtimeMs / 1000 });
    }
    await action();
  } catch (error) {
    const rollbackErrors = [];
    for (const { file, bytes, atime, mtime } of removed.reverse()) {
      try {
        writeFileBytes(file, bytes);
        fs.utimesSync(file, atime, mtime);
      } catch (failure) { rollbackErrors.push(failure); }
    }
    if (rollbackErrors.length) {
      throw new Error('Google 账号操作失败，未能恢复原来的登录存储。', {
        cause: new AggregateError([error, ...rollbackErrors]),
      });
    }
    throw error;
  }
}
function extractProfileEmail(data) {
  if (typeof data?.id_token_email === 'string' && data.id_token_email.trim()) return data.id_token_email;
  try {
    const payload = JSON.parse(Buffer.from(data.id_token.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.email === 'string' && payload.email.trim() ? payload.email : undefined;
  } catch { return undefined; }
}
function parseLogin(slot, value) {
  let data;
  try { data = JSON.parse(slot.payloadOf(value)); } catch { throw new Error(INVALID_LOGIN); }
  // A signed-out language server can leave a record with a null token.
  if (data?.token === null) return undefined;
  const refreshToken = data?.token?.refresh_token;
  if (typeof refreshToken !== 'string' || !refreshToken.trim()) throw new Error(INVALID_LOGIN);
  const hasAccess = typeof data.token.access_token === 'string' && Boolean(data.token.access_token.trim());
  const email = extractProfileEmail(data);
  if (!email) {
    // A live native login may have both tokens but no identity. It must still
    // take precedence over a stale file, and must never become a saved profile.
    if (hasAccess) return { identityMissing: true };
    throw new Error(INVALID_LOGIN);
  }
  const profile = data.id_token_email === email ? data : { ...data, id_token_email: email };
  return { profile, email, refreshToken, hasAccess,
    expiry: typeof data.token.expiry === 'string' ? data.token.expiry : undefined };
}
function credentialOf(slot, value) {
  const login = parseLogin(slot, value);
  if (!login) throw new Error(INVALID_LOGIN);
  if (login.identityMissing) throw new Error(MISSING_IDENTITY);
  return login;
}
async function readLogin(slot, { allowMissingIdentity = false } = {}) {
  const value = await slot.read();
  if (value === undefined) return undefined;
  const login = parseLogin(slot, value);
  if (!login) return undefined;
  if (login.identityMissing) {
    if (allowMissingIdentity) return login;
    throw new Error(MISSING_IDENTITY);
  }
  return { value, email: login.email, hasAccess: login.hasAccess };
}

function isTokenlessPayload(payload) {
  try {
    const data = JSON.parse(payload);
    return Boolean(data && typeof data === 'object' && !Array.isArray(data) && data.token === null);
  } catch { return false; }
}
function isUnifiedPayload(payload) {
  try { return JSON.parse(payload)?.unified === true; } catch { return false; }
}
async function keyringReady(keyring) {
  return keyring?.isAvailable ? await keyring.isAvailable() : Boolean(keyring);
}

function createCompositeCredentialSlot({ keyring, filePath, keyringMarkerPath, unifiedKeyring,
  unifiedFilePath, unifiedFlagPath, env = process.env, markerTtlMs = 60 * 60 * 1000 }) {
  const regular = { kr: keyring, fp: filePath };
  const unified = { kr: unifiedKeyring, fp: unifiedFilePath };
  const active = () => statIfPresent(unifiedFlagPath) ? unified : regular;
  const fileValue = file => {
    const payload = readFilePayload(file);
    return payload !== undefined && !isTokenlessPayload(payload) ? keyring.valueFromPayload(payload) : undefined;
  };

  async function requireKeyring(kr) {
    if (!await keyringReady(kr)) throw new Error(KEYRING_UNAVAILABLE);
  }
  async function read() {
    const { kr, fp } = active();
    if (isForceFileEnv(env)) return fileValue(fp);
    await requireKeyring(kr);
    if (isKeyringMarkerActive(keyringMarkerPath, markerTtlMs)) return fileValue(fp);
    let value;
    let readError;
    try { value = await kr.read(); } catch (error) { readError = error; }
    if (value !== undefined) {
      try {
        if (parseLogin(kr, value)) return value;
      } catch {
        // A malformed login must not hide a valid fallback. If neither works,
        // preserve the original value so the account list can report its error.
      }
    }
    const fallback = fileValue(fp);
    if (fallback !== undefined) return fallback;
    if (readError) throw readError;
    return value;
  }
  function setUnifiedFlag(enabled) {
    if (enabled) writeFileBytes(unifiedFlagPath, '');
    else removeFile(unifiedFlagPath);
  }
  async function activateSlot(previous, isUnified, removePreviousKeyring) {
    // A locked fallback must stop the switch before exposing the replacement.
    return retireLoginFiles([previous.fp], async () => {
      setUnifiedFlag(isUnified);
      try {
        if (removePreviousKeyring) await previous.kr?.remove();
      } catch (error) {
        try { setUnifiedFlag(!isUnified); } catch (rollbackError) {
          throw new Error('未能恢复原来的 Google 登录模式。', {
            cause: new AggregateError([error, rollbackError]),
          });
        }
        throw error;
      }
    });
  }
  async function write(value) {
    const payload = keyring.payloadOf(value);
    const isUnified = isUnifiedPayload(payload);
    const switchingMode = isUnified !== Boolean(statIfPresent(unifiedFlagPath));
    const target = isUnified ? unified : regular;
    const other = isUnified ? regular : unified;
    if (isForceFileEnv(env)) {
      writeFileBytes(target.fp, payload);
      if (switchingMode) await activateSlot(other, isUnified, false);
      return;
    }
    await requireKeyring(target.kr);
    if (switchingMode && other.kr) await requireKeyring(other.kr);
    let writeError;
    try {
      // Stop on a locked file or marker before making the next keyring login visible.
      await retireLoginFiles([target.fp, keyringMarkerPath], async () => {
        try { await target.kr.write(value); } catch (error) {
          writeError = error;
          throw error;
        }
        if (switchingMode) await activateSlot(other, isUnified, true);
      });
      return;
    } catch (error) {
      if (error !== writeError) throw error;
    }
    const previous = readFileRaw(target.fp);
    writeFileBytes(target.fp, payload);
    try {
      await target.kr.remove();
    } catch (error) {
      if (previous !== undefined) writeFileBytes(target.fp, previous);
      else removeFile(target.fp);
      throw new Error(error.message || writeError.message, { cause: error });
    }
    if (switchingMode) await activateSlot(other, isUnified, true);
  }
  async function remove() {
    const hadUnifiedFlag = Boolean(statIfPresent(unifiedFlagPath));
    const fileOnly = isForceFileEnv(env);
    if (!fileOnly) {
      await requireKeyring(keyring);
      if (hadUnifiedFlag && unifiedKeyring) await requireKeyring(unifiedKeyring);
    }
    // Clear the fallback first so a failed removal cannot expose a stale login.
    await retireLoginFiles([filePath, unifiedFilePath, unifiedFlagPath], async () => {
      if (fileOnly) return;
      await keyring.remove();
      if (hadUnifiedFlag && unifiedKeyring) await unifiedKeyring.remove();
    });
  }
  return {
    read, write, remove, payloadOf: keyring.payloadOf, valueFromPayload: keyring.valueFromPayload,
    ...(typeof keyring.isAvailable === 'function' && { isAvailable: () => keyring.isAvailable() }),
  };
}

function labSlot() {
  let createSlot;
  if (process.platform === 'darwin') createSlot = account => createKeychainSlot({ service: 'gemini', account });
  else if (process.platform === 'win32') createSlot = account => createWindowsCredentialSlot({ target: `gemini:${account}`, user: account });
  else if (process.platform === 'linux') createSlot = account => createLinuxCredentialSlot({ service: 'gemini', account });
  else return undefined;
  const directory = path.join(os.homedir(), '.agy-lab');
  return createCompositeCredentialSlot({
    keyring: createSlot('agy-lab-001'),
    filePath: path.join(directory, 'jetski-standalone-oauth-token'),
    keyringMarkerPath: path.join(directory, 'cache', 'agy-lab-001-keyring-unavailable'),
    unifiedKeyring: createSlot('agy-lab-001-unified'),
    unifiedFilePath: path.join(directory, 'jetski-standalone-oauth-token-unified'),
    unifiedFlagPath: path.join(directory, 'agy-lab-001-unified-session'),
  });
}
module.exports = { credentialOf, readLogin, createKeychainSlot, createWindowsCredentialSlot, createCompositeCredentialSlot, labSlot };
