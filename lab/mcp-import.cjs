'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isObject: object, parseMcpConfig, parseMcpConfigBuffer, mergeMcpServers } = require('./mcp-json.cjs');

const LIMIT = 1024 * 1024;
const IMPORT_DIRECTORY = '.agy-lab-mcp-import';
const UNSUPPORTED_LINK = new Set(['EXDEV', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK']);
const FIELDS = new Set(['command', 'args', 'env', 'headers', 'url', 'serverUrl', 'httpUrl', 'type', 'transport', 'disabled', 'timeout', 'cwd']);
const URL_FIELDS = ['url', 'serverUrl', 'httpUrl'];
const PLACEHOLDER = /^\$\{[A-Za-z0-9_.:-]+\}$/;
const SENSITIVE = /(?:^|[^a-z0-9])(?:sk-[a-z0-9_-]+|gh[pousr]_[a-z0-9_]+|glpat-[a-z0-9_-]+|xox[baprs]-[a-z0-9-]+|AIza[a-z0-9_-]+|Bearer\s+\S+)/i;
const SECRET_FLAG = /^(?:--(?:api[-_]?key|access[-_]?token|token|secret|password|auth(?:orization)?|bearer|key)|-k)(?:=(.*))?$/i;

const contentId = text => createHash('sha256').update(text, 'utf16le').digest('hex');
const safeName = value => /^[\p{L}\p{N}_. -]{1,100}$/u.test(value) && value.trim() && !SENSITIVE.test(value);

function parseDocument(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > LIMIT) throw new Error('MCP 配置必须为不超过 1 MB 的 JSON。');
  const { document } = parseMcpConfig(text, 'MCP 配置');
  return object(document.mcpServers) ? document : { ...document, mcpServers: {} };
}

function cleanUrl(value) {
  if (typeof value !== 'string' || SENSITIVE.test(value)) throw new Error('MCP 地址可能包含凭据。');
  let url;
  try { url = new URL(value); } catch { throw new Error('MCP 地址无效。'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('MCP 地址须使用 HTTP 或 HTTPS。');
  if (url.username || url.password || value.includes('?') || value.includes('#')) {
    throw new Error('地址包含认证信息、查询参数或片段，请在 Lab 内单独配置。');
  }
  return url;
}

function cleanArguments(args) {
  if (!Array.isArray(args) || args.some(value => typeof value !== 'string')) throw new Error('启动参数须为字符串列表。');
  for (const [index, value] of args.entries()) {
    const flag = SECRET_FLAG.exec(value);
    if (SENSITIVE.test(value) || (flag && !PLACEHOLDER.test(flag[1] ?? args[index + 1] ?? ''))) {
      throw new Error('启动参数疑似包含凭据，请在 Lab 内单独配置。');
    }
  }
}

function validateCleanMcpServer(entry) {
  if (!object(entry) || Object.keys(entry).some(key => !FIELDS.has(key))) throw new Error('包含不支持的字段，请在 Lab 内单独配置。');
  const endpoints = URL_FIELDS.filter(key => Object.hasOwn(entry, key));
  const local = Object.hasOwn(entry, 'command');
  if (Number(local) + endpoints.length !== 1) throw new Error('请选择一种 MCP 启动方式。');
  if (local && (typeof entry.command !== 'string' || !entry.command.trim() || SENSITIVE.test(entry.command))) {
    throw new Error('MCP 命令无效。');
  }
  const transport = local ? path.win32.basename(path.posix.basename(entry.command)) : cleanUrl(entry[endpoints[0]]).origin;
  for (const field of ['env', 'headers']) {
    if (!Object.hasOwn(entry, field)) continue;
    if (!object(entry[field]) || Object.entries(entry[field]).some(([key, value]) =>
      SENSITIVE.test(key) || typeof value !== 'string' || (value !== '' && !PLACEHOLDER.test(value)))) {
      throw new Error('环境变量和请求头仅允许空值或变量占位符。');
    }
  }
  if (Object.hasOwn(entry, 'args')) cleanArguments(entry.args);
  if (['cwd', 'type', 'transport'].some(key => Object.hasOwn(entry, key) && (typeof entry[key] !== 'string' || SENSITIVE.test(entry[key]))) ||
      (Object.hasOwn(entry, 'disabled') && typeof entry.disabled !== 'boolean') ||
      (Object.hasOwn(entry, 'timeout') && (!Number.isFinite(entry.timeout) || entry.timeout <= 0))) {
    throw new Error('MCP 选项格式无效。');
  }
  return transport;
}

function localStat(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error('Lab MCP 配置路径包含链接，无法访问。');
  return stat;
}

function localMcpConfig(profile) {
  const gemini = path.join(profile, 'gemini');
  const directory = path.join(gemini, 'config');
  // Check parents before looking at children so a linked directory is never traversed.
  for (const parent of [profile, gemini, directory]) localStat(parent);
  const file = path.join(directory, 'mcp_config.json');
  return { directory, file, stat: localStat(file) };
}

function ensureMcpConfigDir(profile) {
  const { directory } = localMcpConfig(profile);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function readExisting({ file, stat }) {
  if (!stat) return parseMcpConfig('');
  if (!stat.isFile() || stat.size > LIMIT) throw new Error('Lab MCP 配置不是受支持的本地 JSON 文件。');
  return parseMcpConfigBuffer(fs.readFileSync(file), 'Lab MCP 配置');
}

function inspectMcpJson(text, profile) {
  const entries = Object.entries(parseDocument(text).mcpServers);
  if (!entries.length) throw new Error('这份配置没有 MCP 服务。');
  const existing = readExisting(localMcpConfig(profile)).document.mcpServers ?? {};
  const servers = entries.map(([name, entry]) => {
    if (!safeName(name)) return { blockedReason: '服务名称不适合导入。' };
    const existsInLab = Object.hasOwn(existing, name);
    try {
      return { name, transport: validateCleanMcpServer(entry), existsInLab, defaultSelected: !existsInLab };
    } catch (error) {
      return { name, existsInLab, blockedReason: error.message };
    }
  });
  return { servers, contentId: contentId(text) };
}

function importPaths(directory) {
  const staging = path.join(directory, IMPORT_DIRECTORY);
  return {
    staging,
    previous: path.join(staging, 'previous.json'),
    next: path.join(staging, 'next.json'),
    claim: path.join(staging, 'copy-claim'),
  };
}

function clearImport({ staging, previous, next, claim }) {
  fs.rmSync(path.join(staging, 'link-probe'), { force: true }); // Remove probes left by older Lab builds.
  fs.rmSync(claim, { force: true });
  fs.rmSync(next, { force: true });
  fs.rmSync(previous, { force: true });
  fs.rmdirSync(staging);
}

function identity(stat) {
  return stat?.isFile() ? `${stat.dev}:${stat.ino}` : '';
}

function liveIdentity(file) {
  return identity(fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }));
}

function readImportFile(file) {
  const stat = localStat(file);
  if (!stat?.isFile() || stat.size > LIMIT) throw new Error('MCP 导入暂存文件无效。');
  return fs.readFileSync(file);
}

function publishImport(paths, source, file) {
  try {
    fs.linkSync(paths[source], file);
    return;
  } catch (error) {
    if (!UNSUPPORTED_LINK.has(error.code)) throw error;
  }

  const payload = readImportFile(paths[source]);
  // Record ownership only for a copy. An external rename never changes the file this fd writes to.
  const claim = fs.openSync(paths.claim, 'wx', 0o600);
  let fd;
  try {
    fd = fs.openSync(file, 'ax', 0o600);
    const owner = identity(fs.fstatSync(fd, { bigint: true }));
    fs.writeFileSync(claim, `${source}:${owner}\n`);
    if (fs.fstatSync(fd).size !== 0) throw new Error('MCP 配置已被其他程序更新。');
    fs.writeFileSync(fd, payload);
    if (liveIdentity(file) !== owner || fs.fstatSync(fd).size !== payload.length) {
      throw new Error('MCP 配置已被其他程序更新。');
    }
  } finally {
    fs.closeSync(claim);
    if (fd !== undefined) fs.closeSync(fd);
    else fs.unlinkSync(paths.claim); // Publishing never acquired the live path.
  }
}

function finishClaim(paths, file) {
  const claim = localStat(paths.claim);
  if (!claim) return false;
  if (!claim.isFile() || claim.size > 128) throw new Error('MCP 导入恢复标记无效。');
  const match = /^(next|previous):(\d+:\d+)\n$/.exec(fs.readFileSync(paths.claim, 'utf8'));
  if (!match || liveIdentity(file) !== match[2]) return false;
  const payload = readImportFile(paths[match[1]]);
  const flags = fs.constants.O_RDWR | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(file, flags);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (identity(stat) !== match[2] || stat.size > payload.length) return false;
    const current = fs.readFileSync(fd);
    // A same-file edit can still occur. Resume only a prefix of the staged bytes.
    if (!payload.subarray(0, current.length).equals(current) || fs.fstatSync(fd).size !== current.length) return false;
    fs.writeFileSync(fd, payload.subarray(current.length));
    if (liveIdentity(file) !== match[2] || fs.fstatSync(fd).size !== payload.length) return false;
    return match[1];
  } finally {
    fs.closeSync(fd);
  }
}

function archiveImport(paths, name) {
  const archive = `${paths.staging}.recovery-${randomUUID()}`;
  fs.renameSync(paths.staging, archive);
  return path.join(archive, `${name}.json`);
}

function recoverMcpImport(profile) {
  const paths = importPaths(path.join(profile, 'gemini', 'config'));
  // Untouched profiles need no import recovery, including those with a custom directory layout.
  if (!fs.lstatSync(paths.staging, { throwIfNoEntry: false })) return undefined;
  const { file, stat } = localMcpConfig(profile);
  if (!localStat(paths.staging)?.isDirectory()) throw new Error('MCP 导入暂存位置不是目录。');
  const previous = localStat(paths.previous);
  if (previous && !previous.isFile()) throw new Error('MCP 导入备份不是普通文件。');
  if (localStat(paths.claim)) {
    if (stat) {
      const completed = finishClaim(paths, file);
      if (!completed || (completed === 'next' && previous)) return archiveImport(paths, previous ? 'previous' : 'next');
      clearImport(paths);
      return undefined;
    }
    fs.unlinkSync(paths.claim);
  }
  if (previous && !stat) {
    try {
      publishImport(paths, 'previous', file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return archiveImport(paths, 'previous');
    }
  } else if (previous) {
    return archiveImport(paths, 'previous');
  }
  clearImport(paths);
  return undefined;
}

function writeImport(profile, additions) {
  const config = localMcpConfig(profile);
  const existing = readExisting(config);
  const existingServers = existing.document.mcpServers ?? {};
  if (Object.keys(additions).some(name => Object.hasOwn(existingServers, name))) {
    throw new Error('Lab 已有同名 MCP 服务，不会覆盖。');
  }
  const output = mergeMcpServers(existing, additions);
  if (Buffer.byteLength(output, 'utf8') > LIMIT) throw new Error('合并后的 MCP 配置超过 1 MB。');

  const { directory, file } = config;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const paths = importPaths(directory);
  fs.mkdirSync(paths.staging, { mode: 0o700 });
  let published = false;
  let finished = false;
  let interrupted = false;

  try {
    fs.writeFileSync(paths.next, output, { flag: 'wx', mode: 0o600 });
    // The native MCP editor and external editors can save while the import is being prepared.
    const latest = localMcpConfig(profile);
    if (Boolean(latest.stat) !== Boolean(config.stat) || readExisting(latest).text !== existing.text) return false;
    if (latest.stat) {
      try { fs.renameSync(file, paths.previous); }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      if (readExisting({ file: paths.previous, stat: localStat(paths.previous) }).text !== existing.text) return false;
    }
    try { publishImport(paths, 'next', file); }
    catch (error) {
      if (error.code === 'EEXIST') return false;
      if (!localStat(paths.claim)) throw error;
      interrupted = true;
      throw new Error(`MCP 配置保存未完成，重启 Lab 后将尝试恢复。暂存配置位于 ${paths.staging}`, { cause: error });
    }
    published = true;
    // An editor holding the old file open can still write to the captured version.
    finished = !latest.stat || readExisting({ file: paths.previous, stat: localStat(paths.previous) }).text === existing.text;
    return finished;
  } finally {
    if (finished) clearImport(paths);
    else if (!interrupted) {
      const archive = recoverMcpImport(profile);
      if (archive) {
        const result = published ? '已导入，但同时检测到其他修改。' : 'MCP 配置已被其他程序更新，本次导入取消。';
        throw new Error(`${result} 另一份配置已保留在 ${archive}`);
      }
    }
  }
}

function importMcpJson(text, previewId, selected, profile) {
  const servers = parseDocument(text).mcpServers;
  if (previewId !== contentId(text)) throw new Error('MCP 配置已更改，请重新预览。');
  if (!Array.isArray(selected) || !selected.length || selected.some(name => typeof name !== 'string' || !safeName(name))) {
    throw new Error('请选择要导入的 MCP 服务。');
  }
  const additions = Object.create(null);
  const imported = [...new Set(selected)];
  for (const name of imported) {
    if (!Object.hasOwn(servers, name)) throw new Error('所选 MCP 服务不在这份配置里。');
    validateCleanMcpServer(servers[name]);
    additions[name] = servers[name];
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (writeImport(profile, additions)) return { imported };
  }
  throw new Error('Lab MCP 配置正在被修改，请稍后重新导入。');
}

module.exports = { inspectMcpJson, importMcpJson, ensureMcpConfigDir, recoverMcpImport };
