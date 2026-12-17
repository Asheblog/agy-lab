'use strict';

// Optionally shares conversation history with the original app (user request, 2026-11-29).
// "separate" (the default) keeps the Lab's own history. "shared" links the history directories
// to the original app's copies; the Lab's own ones are kept beside them as `*.lab-local` and
// come back when the user returns to "separate". The summary database and the legacy summaries
// file stay Lab-only: the language server rebuilds its summaries from the conversations
// directory at startup, and replaces the legacy file on every write, which would break a link.
// `presence` holds the per-conversation locks, so sharing it keeps the two apps from working
// in one conversation at once. The project registry lives in the sibling config tree.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mergeProjects } = require('./history-projects.cjs');
const { sameLink } = require('./shared-config.cjs');
const { removeEntryNoFollow } = require('./safe-remove.cjs');

const HISTORY = ['conversations', 'brain', 'annotations', 'chapter_titles', 'presence'];
const MODES = ['separate', 'shared'];

function settingFile(userData) {
  return path.join(userData, 'history-sync.json');
}

function readMode(userData) {
  const file = settingFile(userData);
  if (!fs.existsSync(file)) return 'separate';
  let setting;
  try {
    setting = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`无法读取对话记录设置 ${file}：${error.message}`, { cause: error });
  }
  return MODES.includes(setting?.mode) ? setting.mode : 'separate';
}

// The language server keeps the history open, so a new mode applies on the next start.
function writeMode(userData, mode) {
  if (!MODES.includes(mode)) throw new Error('对话记录模式无效。');
  const file = settingFile(userData);
  fs.writeFileSync(file + '.tmp', JSON.stringify({ mode }), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  return mode;
}

function prepareChanges(labAppDir, originalAppDir, mode, staging, platform) {
  const changes = [];
  const entries = HISTORY.map(rel => ({
    rel, target: path.join(labAppDir, rel), source: path.join(originalAppDir, rel),
  }));
  entries.push({
    rel: 'projects', target: path.join(path.dirname(labAppDir), 'config', 'projects'),
    source: path.join(path.dirname(originalAppDir), 'config', 'projects'),
  });
  for (const { rel, target, source } of entries) {
    const current = fs.lstatSync(target, { throwIfNoEntry: false });
    const backup = `${target}.lab-local`;
    const isShared = current?.isSymbolicLink() && sameLink(target, source, platform);
    if (mode === 'separate') {
      if (current && !isShared) continue;
      const replacement = fs.lstatSync(backup, { throwIfNoEntry: false }) ? backup : null;
      if (isShared || replacement) {
        const previous = isShared ? path.join(staging, `${rel}.previous`) : null;
        changes.push({ rel, target, previous, replacement, backup });
      }
      continue;
    }
    fs.mkdirSync(source, { recursive: true });
    if (rel === 'projects') {
      // Opening "/." checks both listing and traversal, including an already-shared registry.
      fs.opendirSync(source + path.sep + '.').closeSync();
    }
    if (isShared) continue;
    if (current && fs.lstatSync(backup, { throwIfNoEntry: false })) {
      throw new Error(`无法保留 ${target}：${backup} 已存在。`);
    }
    const replacement = path.join(staging, `${rel}.link`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(path.resolve(source), replacement, platform === 'win32' ? 'junction' : 'dir');
    // Keep the backup beside the original entry so relative user links still resolve there.
    changes.push({ rel, target, previous: current ? backup : null, replacement, backup, source });
  }
  return changes;
}

function rollbackChanges(changes, mode) {
  const failures = [];
  for (const change of changes.reverse()) {
    try {
      if (change.installed) {
        if (mode === 'shared') fs.unlinkSync(change.target);
        else fs.renameSync(change.target, change.backup);
      }
      if (change.moved) fs.renameSync(change.previous, change.target);
    } catch (error) {
      failures.push(`${change.rel}: ${error.message}`);
    }
  }
  return failures;
}

function applyHistoryMode(labAppDir, originalAppDir, mode, { platform = process.platform, log = console } = {}) {
  if (!MODES.includes(mode)) throw new Error('对话记录模式无效。');
  fs.mkdirSync(labAppDir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(labAppDir, '.agy-history-'));
  let changes = [];
  const addedProjects = [];
  let keepStaging = false;
  try {
    changes = prepareChanges(labAppDir, originalAppDir, mode, staging, platform);
    for (const change of changes) {
      if (change.previous) {
        fs.renameSync(change.target, change.previous);
        change.moved = true;
      }
      if (mode === 'shared' && change.rel === 'projects') {
        // A missing or dangling backup has no projects to merge; access errors must roll back.
        if (fs.statSync(change.backup, { throwIfNoEntry: false })) {
          mergeProjects(change.backup, change.source, addedProjects);
        }
      }
      if (change.replacement) {
        fs.renameSync(change.replacement, change.target);
        change.installed = true;
      }
    }
  } catch (error) {
    const failures = rollbackChanges(changes, mode);
    for (const file of addedProjects) {
      try { fs.unlinkSync(file); } catch (undoError) { failures.push(`${file}: ${undoError.message}`); }
    }
    keepStaging = failures.length > 0;
    const recovery = keepStaging ? ` 回滚未完成：${failures.join('; ')}。中间文件保留在 ${staging}。` : '';
    throw new Error(`无法切换对话记录：${error.message}${recovery}`, { cause: error });
  } finally {
    if (!keepStaging) removeEntryNoFollow(staging);
  }
  for (const change of changes) log.info(`[agy-lab] history ${change.rel}: ${mode}`);
}

// Whether the original app is running. A failed check counts as not running: it only decides
// whether to warn, and must not keep the Lab from starting.
// The Lab's own executables are named "Antigravity Lab" or live in "AGY Lab.app", so none matches.
function processCheck(platform) {
  if (platform === 'win32') return ['tasklist', ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH']];
  if (platform === 'darwin') return ['pgrep', ['-f', 'Antigravity\\.app/Contents/MacOS/Antigravity']];
  return ['pgrep', ['-x', 'antigravity']];
}

function originalRunning(platform = process.platform, run = spawnSync) {
  const [command, args] = processCheck(platform);
  const result = run(command, args, { encoding: 'utf8', timeout: 3000, windowsHide: true });
  if (result.error) return false;
  if (platform === 'win32') return /"Antigravity\.exe"/i.test(result.stdout || '');
  return result.status === 0;
}

function confirmSharedStartup(dialog) {
  if (!originalRunning()) return true;
  return dialog.showMessageBoxSync({
    type: 'warning', buttons: ['退出 Lab', '仍然打开'], defaultId: 0, cancelId: 0,
    message: '原版 Antigravity 正在运行',
    detail: 'Lab 与原版共用对话和项目，同时编辑可能覆盖对方的更改。建议先退出原版，再打开 Lab。',
  }) === 1;
}

// Applies the saved mode before the language server starts. Returns the active mode, or undefined
// when Lab should exit. A shared setup that cannot start offers the Lab's own history instead,
// since the setting is otherwise reachable only from inside the app.
function prepareHistory({ userData, originalAppDir, dialog, confirmShared = confirmSharedStartup, log = console }) {
  const labAppDir = path.join(userData, 'gemini', 'agy-lab');
  let mode;
  let failure;
  try {
    mode = readMode(userData);
    if (mode === 'shared' && !confirmShared(dialog)) return undefined;
    applyHistoryMode(labAppDir, originalAppDir, mode, { log });
    return mode;
  } catch (error) {
    failure = error;
  }
  if (mode === 'separate') {
    dialog.showErrorBox('AGY Lab 无法启动', failure.message);
    return undefined;
  }
  const choice = dialog.showMessageBoxSync({
    type: 'error', buttons: ['退出 Lab', '改用独立记录'], defaultId: 0, cancelId: 0,
    message: '无法准备对话记录',
    detail: `${failure.message}\n\n「改用独立记录」会停止与原版同步并恢复 Lab 自己的对话和项目，不更改原版的数据。`,
  });
  if (choice !== 1) return undefined;
  try {
    applyHistoryMode(labAppDir, originalAppDir, 'separate', { log });
    return writeMode(userData, 'separate');
  } catch (error) {
    dialog.showErrorBox('AGY Lab 无法启动', error.message);
    return undefined;
  }
}

let active;

function startHistory(options) {
  active = prepareHistory(options);
  return active;
}

// The mode this run started with. A saved change waits for the next start, also in WSL distros.
function activeMode() {
  return active;
}

module.exports = {
  HISTORY, readMode, writeMode, applyHistoryMode, startHistory, activeMode, originalRunning, confirmSharedStartup,
};
