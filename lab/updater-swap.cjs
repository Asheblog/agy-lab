'use strict';

const fs = require('node:fs');
let rawFs = fs;
try { rawFs = require('original-fs'); } catch { /* plain Node runtime */ }
const path = require('node:path');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { PassThrough } = require('node:stream');

const RESULT_FILE = 'last-result.json';
const PLAN_FILE = 'swap-plan.json';
const HELPER_FILE = 'swap_helper.py';
const LOG_FILE = 'swap.log';
const PROGRESS_FILE = 'swap-progress.json';

function updaterDir(userData) {
  return path.join(userData, 'updater');
}

function recoveryScriptPath(dir, platform) {
  const extension = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'command' : 'sh';
  return path.join(dir, `recover-update.${extension}`);
}

function writeRecoveryScript(dir, platform, pythonCmd, helperPath, planPath) {
  const command = [pythonCmd.command, ...pythonCmd.args, helperPath, '--plan', planPath, '--recover'];
  const script = platform === 'win32'
    ? ['@echo off', 'setlocal DisableDelayedExpansion', 'chcp 65001 >nul',
      command.map(arg => `"${arg.replaceAll('%', '%%')}"`).join(' '), ''].join('\r\n')
    : `#!/bin/sh\nexec ${command.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')}\n`;
  fs.writeFileSync(recoveryScriptPath(dir, platform), script, { mode: 0o700 });
}

function assertSwapNotPending(dir, platform) {
  if (fs.existsSync(path.join(dir, PROGRESS_FILE))) {
    throw new Error(`上一次更新尚未完成。请先运行 ${recoveryScriptPath(dir, platform)} 恢复。`);
  }
}

function stageSwapHelper(userData, helperSource = path.join(__dirname, 'updater-swap.py')) {
  const dir = updaterDir(userData);
  assertSwapNotPending(dir, process.platform);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = path.join(dir, HELPER_FILE);
  fs.writeFileSync(dest, fs.readFileSync(helperSource), { mode: 0o700 });
  return dest;
}

function isMacLauncherPid(pid) {
  try {
    const comm = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8',
      timeout: 2000,
    }).trim();
    return path.basename(comm) === 'AGYLabLauncher';
  } catch {
    return false;
  }
}

function collectWatchPids(platform = process.platform) {
  const pids = [process.pid];
  if (platform === 'darwin' && Number.isInteger(process.ppid) && process.ppid > 1 && isMacLauncherPid(process.ppid)) {
    pids.push(process.ppid);
  }
  return pids;
}

function prepareSwapPlan({
  userData,
  targetPath,
  stagedPath,
  stagingRoot,
  relaunchPath,
  fromVersion,
  toVersion,
  platform = process.platform,
  pids = collectWatchPids(platform),
  relaunchOnFailure = true,
  pythonCmd,
  helperPath,
}) {
  const dir = updaterDir(userData);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSwapNotPending(dir, platform);
  const stamp = `${Date.now()}-${process.pid}`;
  const backupName = `.agy-lab-backup-${String(fromVersion || 'prev').replace(/[^a-zA-Z0-9._-]/g, '_')}-${stamp}`;
  const backup = path.join(path.dirname(targetPath), backupName);
  const resultFile = path.join(dir, RESULT_FILE);
  const plan = {
    platform,
    pids,
    target: targetPath,
    staged: stagedPath,
    stagingRoot,
    backup,
    relaunch: relaunchPath,
    resultFile,
    fromVersion,
    toVersion,
    relaunchOnFailure,
  };
  const planPath = path.join(dir, PLAN_FILE);
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600 });
  if (pythonCmd && helperPath) writeRecoveryScript(dir, platform, pythonCmd, helperPath, planPath);
  return { planPath, plan, logPath: path.join(dir, LOG_FILE) };
}

function launchSwapHelper({ pythonCmd, helperPath, planPath, workDir, logPath }) {
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(logPath, 'w', 0o600);
  return new Promise((resolve, reject) => {
    let settled = false;
    const closeLog = () => {
      try { fs.closeSync(logFd); } catch { /* ignore */ }
    };
    let child;
    try {
      child = spawn(pythonCmd.command, [...pythonCmd.args, helperPath, '--plan', planPath], {
        cwd: workDir,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
      });
    } catch (error) {
      closeLog();
      reject(error);
      return;
    }
    child.once('error', error => {
      if (settled) return;
      settled = true;
      closeLog();
      reject(error);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      closeLog();
      child.unref();
      resolve(child);
    });
  });
}

function removeIfExists(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return;
  try {
    // Use original-fs so Electron's ASAR wrapper does not treat app.asar as a directory (ENOTDIR).
    if (rawFs.existsSync(targetPath)) {
      rawFs.rmSync(targetPath, { recursive: true, force: true });
    }
  } catch { /* ignore */ }
}

function cleanupCompletedSwap(result, targetPath) {
  try {
    if (!targetPath || typeof result.target !== 'string') return;
    const target = rawFs.realpathSync(targetPath);
    if (target !== result.target) return;
    const parent = path.dirname(target);
    const sibling = (file, prefix) => typeof file === 'string' && file !== target &&
      path.dirname(file) === parent && path.basename(file).startsWith(prefix) &&
      rawFs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory();
    const matches = (file, identity) => {
      if (!identity) return true; // Results written by previous app versions have no directory identity.
      const info = rawFs.lstatSync(file, { bigint: true });
      return info.dev.toString() === identity[0] && info.ino.toString() === identity[1];
    };
    if (!matches(target, result.installedIdentity)) return;
    if (!result.preserveBackup && sibling(result.backup, '.agy-lab-backup-') && matches(result.backup, result.backupIdentity)) {
      removeIfExists(result.backup);
    }
    if (sibling(result.stagingRoot, '.agy-lab-staging-')) {
      rawFs.rmdirSync(result.stagingRoot);
    }
  } catch { /* ignore */ }
}

function consumeSwapResult(userData, targetPath, platform = process.platform) {
  const dir = updaterDir(userData);
  const file = path.join(dir, RESULT_FILE);
  const recoveryPath = fs.existsSync(path.join(dir, PROGRESS_FILE)) ? recoveryScriptPath(dir, platform) : null;
  const logPath = path.join(dir, LOG_FILE);
  // A result can be durable before the helper removes its journal. Recovery
  // still needs both directory identities until the journal is retired.
  const pending = recoveryPath ? { status: 'interrupted', recoveryPath, logPath } : null;
  if (!fs.existsSync(file)) return pending;
  let result = null;
  try {
    result = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    result = null;
  }
  if (pending) {
    if (result?.status === 'failed') pending.error = result.error;
    return pending;
  }
  try { fs.unlinkSync(file); } catch { /* ignore */ }
  if (!result || typeof result !== 'object') return null;
  if (result.status === 'succeeded') cleanupCompletedSwap(result, targetPath);
  return { ...result, logPath, recoveryPath };
}

function wrapGoogleOAuthForBuild(labDir, tempDir) {
  const existing = path.join(labDir, 'google-oauth-client.json');
  if (!fs.existsSync(existing)) return null;
  const parsed = JSON.parse(fs.readFileSync(existing, 'utf8'));
  const wrapped = parsed?.installed ? parsed : { installed: parsed };
  const file = path.join(tempDir, 'google-oauth-client.json');
  fs.writeFileSync(file, JSON.stringify(wrapped), { mode: 0o600 });
  return file;
}

async function stopBuildTree(child, windows) {
  if (!child.pid) return;
  if (windows) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    await new Promise((resolve, reject) => {
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, error => {
        if (error && child.exitCode === null && child.signalCode === null) reject(error);
        else resolve();
      });
    });
    return;
  }
  // The private process group also owns the build's npm, compiler and packaging children.
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function runUpdateBuild(pythonCmd, scriptPath, args, env, logStream, { signal, onStage } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const windows = process.platform === 'win32';
    const child = spawn(pythonCmd.command, [...pythonCmd.args, scriptPath, ...args], {
      env,
      detached: !windows,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stopped;
    const abort = () => {
      stopped = stopBuildTree(child, windows).catch(cause =>
        new Error('无法终止全部更新构建进程。', { cause }));
    };
    signal?.addEventListener('abort', abort, { once: true });

    let buffer = '';
    let stderrTail = '';
    let donePayload = null;
    let errorMessage = null;
    child.stdout.on('data', chunk => {
      const text = chunk.toString('utf8');
      logStream.write(text);
      buffer += text;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith('{')) continue;
        try {
          const event = JSON.parse(line);
          if (event.stage === 'done') donePayload = event;
          else if (event.stage === 'error') errorMessage = event.message;
          else onStage?.(event);
        } catch { /* ignore */ }
      }
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8');
      logStream.write(text);
      stderrTail = (stderrTail + text).slice(-4000);
    });
    child.once('error', error => {
      signal?.removeEventListener('abort', abort);
      reject(error);
    });
    child.once('close', async code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject((await stopped) || signal.reason);
      else if (code === 0 && donePayload) resolve(donePayload);
      else reject(new Error(errorMessage || stderrTail.trim() || `更新构建失败（退出码 ${code}）。`));
    });
  });
}

function createElectronFetch(net) {
  return (url, { method = 'GET', headers = {}, redirect = 'manual', signal } = {}) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('请求已取消。'));
      return;
    }
    const request = net.request({ method, url, redirect });
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined) request.setHeader(key, String(value));
    }
    let settled = false;
    let onRequestError = null;
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const finish = fn => value => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onAbort = () => {
      try { request.abort(); } catch { /* ignore */ }
      finish(reject)(signal.reason || new Error('请求已取消。'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const makeHeaders = raw => ({
      get(name) {
        const value = raw?.[name.toLowerCase()];
        return Array.isArray(value) ? value[0] : (value ?? null);
      },
    });
    request.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      if (settled) {
        try { request.abort(); } catch { /* ignore */ }
        return;
      }
      if (redirect === 'manual') {
        try { request.abort(); } catch { /* ignore */ }
        finish(resolve)({
          ok: false,
          status: statusCode,
          headers: makeHeaders({ ...responseHeaders, location: redirectUrl }),
          body: null,
          json: async () => null,
        });
        return;
      }
      request.followRedirect();
    });
    request.on('response', response => {
      if (settled) {
        try { request.abort(); } catch { /* ignore */ }
        return;
      }
      const status = response.statusCode;
      const wrappedHeaders = makeHeaders(response.headers);
      // Buffer synchronously so data/end emitted before the caller awaits body/json is never lost.
      // Avoid response.pipe(body): Node's pipe attaches its own error listener that rethrows on destroy(err).
      const body = new PassThrough();
      let streamDone = false;
      let responseEnded = false;
      let streamError = null;
      const detachAbort = () => {
        if (streamDone) return;
        streamDone = true;
        onRequestError = null;
        signal?.removeEventListener('abort', onStreamAbort);
      };
      const failBody = err => {
        detachAbort();
        if (err && !streamError) {
          streamError = err;
          body.streamError = err;
        }
        if (body.destroyed) return;
        if (err && body.listenerCount('error') > 0) {
          body.destroy(err);
        } else {
          body.destroy();
        }
      };
      onRequestError = failBody;
      const onStreamAbort = () => {
        try { request.abort(); } catch { /* ignore */ }
        failBody(signal?.reason || new Error('请求已取消。'));
      };
      body.cancel = () => {
        detachAbort();
        if (!body.destroyed) body.destroy();
        try { request.abort(); } catch { /* ignore */ }
      };
      signal?.addEventListener('abort', onStreamAbort, { once: true });
      response.on('data', chunk => {
        if (!body.destroyed && !body.write(chunk)) response.pause?.();
      });
      body.on('drain', () => response.resume?.());
      response.once('end', () => {
        responseEnded = true;
        detachAbort();
        if (!body.destroyed) body.end();
      });
      response.once('aborted', () => failBody(new Error('响应连接已中断。')));
      response.once('close', () => {
        if (responseEnded) detachAbort();
        else failBody(new Error('响应连接已提前关闭。'));
      });
      body.once('close', detachAbort);
      body.once('end', detachAbort);
      response.on('error', err => failBody(err));
      finish(resolve)({
        ok: status >= 200 && status < 300,
        status,
        headers: wrappedHeaders,
        body,
        json: () => new Promise((resJson, rejJson) => {
          if (streamError) {
            rejJson(streamError);
            return;
          }
          if (body.destroyed) {
            rejJson(new Error('响应流已关闭。'));
            return;
          }
          const chunks = [];
          let jsonDone = false;
          const finishJson = fn => value => {
            if (jsonDone) return;
            jsonDone = true;
            fn(value);
          };
          body.on('data', chunk => chunks.push(chunk));
          body.on('end', () => {
            try { finishJson(resJson)(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
            catch (err) { finishJson(rejJson)(err); }
          });
          body.on('error', finishJson(rejJson));
          body.once('close', () => {
            if (!jsonDone) finishJson(rejJson)(streamError || new Error('响应流已关闭。'));
          });
        }),
      });
    });
    request.on('error', err => {
      onRequestError?.(err);
      finish(reject)(err);
    });
    request.end();
  });
}

module.exports = {
  HELPER_FILE,
  LOG_FILE,
  PLAN_FILE,
  RESULT_FILE,
  collectWatchPids,
  consumeSwapResult,
  createElectronFetch,
  launchSwapHelper,
  prepareSwapPlan,
  removeIfExists,
  runUpdateBuild,
  stageSwapHelper,
  updaterDir,
  wrapGoogleOAuthForBuild,
};
