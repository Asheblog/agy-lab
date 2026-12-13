'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isObject, parseMcpConfigBuffer } = require('./mcp-json.cjs');
const { recoverMcpImport } = require('./mcp-import.cjs');

const LIMIT = 1024 * 1024;
const MODES = ['separate', 'shared'];
const EMPTY_CONFIG = Buffer.from('{\n  "mcpServers": {}\n}\n');
const SEPARATE = Object.freeze({ active: 'separate', sourceStatus: 'separate', serverCount: null });
const BACKUP = 'mcp_config.json.lab-local';
const EDITED = 'Lab 的 MCP 配置在同步期间被修改。为避免覆盖改动，请先移走修改后的 mcp_config.json，再重启 Lab。';
const isSha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const settingFile = userData => path.join(userData, 'mcp-sync.json');
const stateFile = userData => path.join(userData, 'mcp-sync-state.json');
const labConfigDir = userData => path.join(userData, 'gemini', 'config');
const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);

function checkedStat(file, label, directory = false) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error(`${label}包含链接，无法访问。`);
  if (stat && !(directory ? stat.isDirectory() : stat.isFile())) {
    throw new Error(`${label}不是${directory ? '目录' : '普通文件'}。`);
  }
  return stat;
}

function labConfigPaths(userData) {
  const gemini = path.join(userData, 'gemini');
  const directory = labConfigDir(userData);
  for (const parent of [userData, gemini, directory]) checkedStat(parent, 'Lab MCP 配置路径', true);
  return { target: path.join(directory, 'mcp_config.json'), backup: path.join(directory, BACKUP) };
}

function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function readBounded(fd, label) {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile()) throw new Error(`${label}不是普通文件。`);
  if (stat.size > LIMIT) throw new Error(`${label}超过 1 MB。`);
  const chunks = [];
  let size = 0;
  while (size <= LIMIT) {
    const chunk = Buffer.allocUnsafe(Math.min(65536, LIMIT + 1 - size));
    const length = fs.readSync(fd, chunk);
    if (!length) return Buffer.concat(chunks, size);
    chunks.push(chunk.subarray(0, length));
    size += length;
  }
  throw new Error(`${label}超过 1 MB。`);
}

function readMetadata(userData, file, label) {
  // An untouched profile may be a directory link. Probe for metadata, but never open it through that link.
  if (!checkedStat(file, label)) return undefined;
  checkedStat(userData, 'Lab 数据目录', true);
  const fd = fs.openSync(file, readFlags);
  try {
    const bytes = readBounded(fd, label);
    try { return JSON.parse(bytes.toString('utf8')); } catch { throw new Error(`无法读取${label}：JSON 无效。`); }
  } finally { fs.closeSync(fd); }
}

function readMode(userData) {
  const setting = readMetadata(userData, settingFile(userData), 'MCP 同步设置');
  return MODES.includes(setting?.mode) ? setting.mode : 'separate';
}

function checkMode(mode) {
  if (!MODES.includes(mode)) throw new Error('MCP 同步模式无效。');
}

function writeMode(userData, mode) {
  checkMode(mode);
  checkedStat(userData, 'Lab 数据目录', true);
  const file = settingFile(userData);
  checkedStat(file, 'MCP 同步设置');
  writeFileAtomic(file, JSON.stringify({ mode }) + '\n');
  return mode;
}

function readState(userData) {
  const state = readMetadata(userData, stateFile(userData), 'MCP 同步状态');
  if (state === undefined) return null;
  if (!isObject(state) || state.version !== 1 || state.managed !== true || typeof state.hasBackup !== 'boolean' ||
      !(state.hasBackup ? isSha256(state.backupSha256) : state.backupSha256 === null) ||
      ![state.managedSha256, state.pendingSha256].every(value => value === null || isSha256(value))) {
    throw new Error('MCP 同步状态无效。');
  }
  return state;
}

function writeState(userData, state) {
  writeFileAtomic(stateFile(userData), JSON.stringify(state) + '\n');
}

function readLabHash(file, label) {
  if (!checkedStat(file, label)) return null;
  const fd = fs.openSync(file, readFlags);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${label}不是普通文件。`);
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(65536);
    let length;
    while ((length = fs.readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, length));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function readOriginalMcpConfig(originalGeminiDir) {
  const directory = path.join(originalGeminiDir, 'config');
  const file = path.join(directory, 'mcp_config.json');
  const label = '原版 MCP 配置';
  let buffer;
  try {
    for (const parent of [originalGeminiDir, directory]) {
      if (!checkedStat(parent, `${label}路径`, true)) return null;
    }
    if (!checkedStat(file, label)) return null;
    const fd = fs.openSync(file, readFlags);
    try { buffer = readBounded(fd, label); } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') throw new Error(`${label}路径包含链接，无法访问。`);
    if (error.code) throw new Error(`无法读取${label}（${error.code}）。`);
    throw error;
  }
  // Native language_server strips one UTF-8 BOM, supports JSONC via hujson.Standardize,
  // and treats empty / comment-only / missing-mcpServers files as zero servers.
  const parsed = parseMcpConfigBuffer(buffer, label);
  return {
    buffer: parsed.empty ? EMPTY_CONFIG : parsed.buffer,
    serverCount: parsed.serverCount,
  };
}

function isManaged(hash, state) {
  return hash !== null && (hash === state.managedSha256 || hash === state.pendingSha256);
}

function backupIsAtTarget(state, targetHash, backupHash) {
  return state.hasBackup && backupHash === null && targetHash === state.backupSha256;
}

function verifyBackup(state, backupHash) {
  if (!state.hasBackup) return;
  if (backupHash !== state.backupSha256) throw new Error(`MCP 同步备份 ${BACKUP} 缺失或已被修改。`);
}

function applySeparate(userData, log) {
  const state = readState(userData);
  if (!state) {
    const backup = path.join(labConfigDir(userData), BACKUP);
    if (checkedStat(backup, 'Lab MCP 备份')) {
      throw new Error(`无法恢复 MCP 配置：存在备份 ${BACKUP}，但缺少对应的同步状态。`);
    }
    return SEPARATE;
  }
  const { target, backup } = labConfigPaths(userData);
  const targetHash = readLabHash(target, 'Lab MCP 配置');
  const backupHash = readLabHash(backup, 'Lab MCP 备份');
  // If the local bytes are already at the target, the backup move did not run or restoration finished.
  if (!backupIsAtTarget(state, targetHash, backupHash)) {
    verifyBackup(state, backupHash);
    if (state.hasBackup) {
      if (targetHash && !isManaged(targetHash, state)) throw new Error(EDITED);
      fs.renameSync(backup, target);
    } else if (isManaged(targetHash, state)) {
      fs.unlinkSync(target);
    }
  }
  fs.rmSync(stateFile(userData), { force: true });
  log.info('[agy-lab] mcp sync: separate');
  return SEPARATE;
}

function installShared(userData, { target, backup }, state, targetHash, backupHash, buffer) {
  const nextHash = sha256(buffer);
  let moveBackup = false;
  if (!state) {
    if (backupHash) throw new Error(`无法开启 MCP 同步：未托管的备份 ${BACKUP} 已存在。`);
    moveBackup = targetHash !== null;
    state = { version: 1, managed: true, hasBackup: moveBackup, backupSha256: targetHash };
  } else if (backupIsAtTarget(state, targetHash, backupHash)) {
    moveBackup = true;
  } else {
    verifyBackup(state, backupHash);
    if (targetHash && !isManaged(targetHash, state)) throw new Error(EDITED);
    if (targetHash === nextHash && state.managedSha256 === nextHash && state.pendingSha256 === null) return;
  }
  // Journal the old and new snapshot hashes before replacing the file so either is recoverable.
  writeState(userData, { ...state, managedSha256: moveBackup ? null : targetHash, pendingSha256: nextHash });
  if (moveBackup) fs.renameSync(target, backup);
  writeFileAtomic(target, buffer);
  writeState(userData, { ...state, managedSha256: nextHash, pendingSha256: null });
}

function applyShared(userData, originalGeminiDir, log) {
  const paths = labConfigPaths(userData);
  const state = readState(userData);
  const source = readOriginalMcpConfig(originalGeminiDir);
  const targetHash = readLabHash(paths.target, 'Lab MCP 配置');
  const backupHash = readLabHash(paths.backup, 'Lab MCP 备份');
  installShared(userData, paths, state, targetHash, backupHash, source?.buffer ?? EMPTY_CONFIG);
  const sourceStatus = source ? 'synced' : 'missing';
  const serverCount = source?.serverCount ?? 0;
  log.info(`[agy-lab] mcp sync: ${sourceStatus} (${serverCount})`);
  return { active: 'shared', sourceStatus, serverCount };
}

function applyMcpMode(userData, originalGeminiDir, mode, { log = console } = {}) {
  checkMode(mode);
  return mode === 'shared' ? applyShared(userData, originalGeminiDir, log) : applySeparate(userData, log);
}

function errorDetail(error) {
  return error.code ? `MCP 配置文件操作失败（${error.code}）。` : error.message;
}

function prepareMcpSync({ userData, originalGeminiDir, dialog, log = console }) {
  try {
    const backup = recoverMcpImport(userData);
    if (backup) log.warn(`[agy-lab] preserved an interrupted MCP import at ${backup}`);
  } catch (error) {
    dialog.showErrorBox('无法恢复 Lab MCP 配置', errorDetail(error));
    return undefined;
  }

  let mode;
  try {
    mode = readMode(userData);
    return applyMcpMode(userData, originalGeminiDir, mode, { log });
  } catch (error) {
    if (mode === 'separate') {
      dialog.showErrorBox('AGY Lab 无法启动', errorDetail(error));
      return undefined;
    }
    const choice = dialog.showMessageBoxSync({
      type: 'error', buttons: ['退出 Lab', '改用独立 MCP 配置'], defaultId: 0, cancelId: 0,
      message: '无法同步全局 MCP 配置',
      detail: `${errorDetail(error)}\n\n「改用独立 MCP 配置」会停止同步并恢复 Lab 原来的配置，不修改原版。`,
    });
    if (choice !== 1) return undefined;
  }
  try {
    const result = applySeparate(userData, log);
    writeMode(userData, 'separate');
    return result;
  } catch (error) {
    dialog.showErrorBox('AGY Lab 无法启动', errorDetail(error));
    return undefined;
  }
}

let activeState;

function startMcpSync(options) {
  activeState = prepareMcpSync(options);
  return activeMode();
}

function activeMode() {
  return activeState?.active;
}

function setWslSyncState(state) {
  if (!state || !MODES.includes(state.active)) return;
  activeState = {
    active: state.active,
    sourceStatus: state.sourceStatus,
    serverCount: state.serverCount ?? null,
  };
}

function getSyncState(userData) {
  return { mode: readMode(userData), ...(activeState ?? SEPARATE) };
}

module.exports = { MODES, readMode, writeMode, applyMcpMode, prepareMcpSync, startMcpSync, activeMode, setWslSyncState, getSyncState };
