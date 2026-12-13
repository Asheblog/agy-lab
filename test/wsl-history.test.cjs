'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFile } = require('node:child_process');
const { applyWslHistory, startWslHistory } = require('../lab/wsl-history.cjs');

const posixOnly = { skip: process.platform === 'win32' };

function fixture(context) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wsl-history-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const lab = path.join(home, '.agy-lab/gemini');
  const original = path.join(home, '.gemini');
  // Runs the in-distro command against a temporary HOME instead of through wsl.exe.
  const run = (_wsl, args, options, done) => execFile('sh', args.slice(4), { ...options, env: { ...process.env, HOME: home } }, done);
  return { home, lab, original, run, apply: mode => applyWslHistory({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode, run }) };
}

function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function writeProject(directory, project) {
  write(path.join(directory, `${project.id}.json`), JSON.stringify(project));
}

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('shares a distro\'s conversations and projects with the original app and restores them', posixOnly, async context => {
  const { lab, original, apply } = fixture(context);
  write(path.join(lab, 'agy-lab/conversations/l.db'), 'lab');
  write(path.join(original, 'antigravity/conversations/o.db'), 'original');
  const labProjects = path.join(lab, 'config/projects');
  const projects = path.join(original, 'config/projects');
  writeProject(projects, { id: 'empty', name: '示例' });
  writeProject(projects, { id: 'same', name: 'original version' });
  writeProject(labProjects, { id: 'mine', name: '示例' });
  writeProject(labProjects, { id: 'same', name: 'lab version' });

  await apply('shared');
  await apply('shared');
  assert.deepEqual(fs.readdirSync(path.join(lab, 'agy-lab/conversations')), ['o.db']);
  assert.ok(fs.lstatSync(path.join(lab, 'agy-lab/presence')).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(labProjects).sort(), ['empty.json', 'mine.json', 'same.json']);
  assert.equal(readJson(path.join(projects, 'mine.json')).name, '示例 2');
  assert.equal(readJson(path.join(projects, 'same.json')).name, 'original version');

  await apply('separate');
  assert.deepEqual(fs.readdirSync(path.join(lab, 'agy-lab/conversations')), ['l.db']);
  assert.deepEqual(fs.readdirSync(labProjects).sort(), ['mine.json', 'same.json']);
  assert.equal(readJson(path.join(labProjects, 'same.json')).name, 'lab version');
  assert.equal(fs.existsSync(path.join(lab, 'agy-lab/brain')), false);
  assert.ok(fs.existsSync(path.join(original, 'antigravity/conversations/o.db')));
});

test('leaves a distro unchanged when a project cannot be merged', posixOnly, async context => {
  const { lab, original, apply } = fixture(context);
  write(path.join(lab, 'agy-lab/conversations/l.db'), 'lab');
  writeProject(path.join(lab, 'config/projects'), { id: 'good', name: 'good' });
  write(path.join(lab, 'config/projects/broken.json'), '{');
  await assert.rejects(apply('shared'), error => {
    assert.match(error.message, /不是有效的 JSON/);
    return error.unchanged === true;
  });
  assert.deepEqual(fs.readdirSync(path.join(lab, 'agy-lab/conversations')), ['l.db']);
  assert.equal(fs.lstatSync(path.join(lab, 'config/projects')).isSymbolicLink(), false);
  assert.deepEqual(fs.readdirSync(path.join(original, 'config/projects')), []);
});

test('restores separate projects without a Lab conversation directory', posixOnly, async context => {
  const { lab, original, apply } = fixture(context);
  const labProjects = path.join(lab, 'config/projects');
  const originalProjects = path.join(original, 'config/projects');
  writeProject(labProjects, { id: 'lab', name: 'Lab' });
  writeProject(originalProjects, { id: 'original', name: 'Original' });

  await apply('shared');
  assert.equal(fs.lstatSync(labProjects).isSymbolicLink(), true);
  fs.rmSync(path.join(lab, 'agy-lab'), { recursive: true });
  await apply('separate');

  assert.equal(fs.lstatSync(labProjects).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(labProjects), ['lab.json']);
  assert.deepEqual(fs.readdirSync(originalProjects).sort(), ['lab.json', 'original.json']);
});

test('separate history needs no Python in a distro that never shared', posixOnly, async context => {
  const { home } = fixture(context);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const run = (_wsl, args, options, done) => execFile('/bin/sh', args.slice(4), { ...options, env: { HOME: home, PATH: bin } }, done);
  await applyWslHistory({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode: 'separate', run });
  await assert.rejects(applyWslHistory({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode: 'shared', run }), /没有 Python 3/);
});

test('a package without the helper reports it and passes no empty argument', posixOnly, async context => {
  const { run } = fixture(context);
  const existsSync = fs.existsSync;
  context.mock.method(fs, 'existsSync', file => !String(file).endsWith('wsl-history.py') && existsSync(file));
  let passed;
  const recording = (wsl, args, ...rest) => { passed = args; run(wsl, args, ...rest); };
  await assert.rejects(applyWslHistory({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode: 'shared', run: recording }),
    error => /不含 WSL 支持/.test(error.message) && error.unchanged === true);
  assert.equal(passed.includes(''), false);
});

test('warns when nothing changed, and otherwise stops before the server opens the wrong history', async context => {
  const warnings = [];
  const saved = [];
  const originalLoad = Module._load;
  context.after(() => { Module._load = originalLoad; });
  Module._load = function(request, ...args) {
    if (request === 'electron') {
      return { app: { getPath: () => '/data' }, dialog: { showMessageBox: async options => warnings.push(options.detail) } };
    }
    if (request === '../wsl') return { WSL_STATE_FILE: 'wsl_state.json', persistWslDistro: (file, distro) => saved.push(distro) };
    return originalLoad.call(this, request, ...args);
  };
  context.mock.method(console, 'error', () => {});
  const failing = code => (_wsl, _args, _options, done) => done(Object.assign(new Error('failed'), { code }), '', 'reason');
  const start = (mode, code) => startWslHistory({ wslExe: 'wsl.exe', distro: 'Ubuntu', mode, run: failing(code) });
  await start('shared', 2);
  assert.match(warnings[0], /reason/);
  assert.deepEqual(saved, []);
  await assert.rejects(start('shared', 3), /reason/);
  await assert.rejects(start('separate', 2), /reason/);
  assert.deepEqual(saved, ['', '']);
});
