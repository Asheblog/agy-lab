'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { linkSharedConfig } = require('../lab/shared-config.cjs');

const quiet = { info() {}, error(message) { throw new Error(message); } };

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shared-'));
  const original = path.join(root, 'original');
  const lab = path.join(root, 'lab');
  fs.mkdirSync(path.join(original, 'skills', 'a'), { recursive: true });
  fs.mkdirSync(path.join(original, 'config', 'skills', 'b'), { recursive: true });
  fs.writeFileSync(path.join(original, 'GEMINI.md'), 'original rules');
  return { root, original, lab };
}

test('links rules and skills, keeps the previous Lab copies, and is idempotent', () => {
  const { root, original, lab } = fixture();
  fs.mkdirSync(path.join(lab, 'skills', 'lab-only'), { recursive: true });
  fs.writeFileSync(path.join(lab, 'GEMINI.md'), 'lab rules');

  linkSharedConfig(lab, original, { log: quiet });
  linkSharedConfig(lab, original, { log: quiet });

  assert.equal(fs.readFileSync(path.join(lab, 'GEMINI.md'), 'utf8'), 'original rules');
  assert.ok(fs.existsSync(path.join(lab, 'skills', 'a')));
  assert.ok(fs.existsSync(path.join(lab, 'config', 'skills', 'b')));
  assert.equal(fs.readFileSync(path.join(lab, 'GEMINI.md.lab-local'), 'utf8'), 'lab rules');
  assert.ok(fs.existsSync(path.join(lab, 'skills.lab-local', 'lab-only')));
  assert.deepEqual(fs.readdirSync(lab).sort(), ['GEMINI.md', 'GEMINI.md.lab-local', 'config', 'skills', 'skills.lab-local']);

  fs.writeFileSync(path.join(lab, 'GEMINI.md'), 'edited in Lab');
  assert.equal(fs.readFileSync(path.join(original, 'GEMINI.md'), 'utf8'), 'edited in Lab');
  fs.rmSync(root, { recursive: true, force: true });
});

test('moves the Lab copy into the original app when the original has none', () => {
  const { root, original, lab } = fixture();
  fs.rmSync(path.join(original, 'GEMINI.md'));
  fs.rmSync(path.join(original, 'config'), { recursive: true });
  fs.mkdirSync(path.join(lab, 'config', 'skills', 'lab-only'), { recursive: true });
  fs.writeFileSync(path.join(lab, 'GEMINI.md'), 'lab rules');

  linkSharedConfig(lab, original, { log: quiet });

  assert.equal(fs.readFileSync(path.join(original, 'GEMINI.md'), 'utf8'), 'lab rules');
  assert.ok(fs.existsSync(path.join(original, 'config', 'skills', 'lab-only')));
  assert.equal(fs.lstatSync(path.join(lab, 'GEMINI.md')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(lab, 'config', 'skills')).isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync(path.join(lab, 'config')), ['skills']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('defers sharing rules while an existing original symlink is offline', { skip: process.platform === 'win32' }, t => {
  const { root, original, lab } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const external = path.join(root, 'offline.md');
  const source = path.join(original, 'GEMINI.md');
  const target = path.join(lab, 'GEMINI.md');
  fs.unlinkSync(source);
  fs.symlinkSync(external, source);
  fs.mkdirSync(lab);
  fs.writeFileSync(target, 'local rules');
  const errors = [];

  linkSharedConfig(lab, original, { log: { info() {}, error: text => errors.push(text) } });
  assert.equal(fs.readlinkSync(source), external);
  assert.equal(fs.lstatSync(target).isFile(), true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'local rules');
  assert.equal(errors.length, 1);

  fs.writeFileSync(external, 'original rules');
  linkSharedConfig(lab, original, { log: quiet });
  assert.equal(fs.readlinkSync(source), external);
  assert.equal(fs.readFileSync(target, 'utf8'), 'original rules');
  assert.equal(fs.readFileSync(`${target}.lab-local`, 'utf8'), 'local rules');
});

test('keeps the only Lab rules file usable if the shared link cannot be installed', async t => {
  for (const stage of ['create link', 'publish link']) {
    await t.test(stage, t => {
      const { root, original, lab } = fixture();
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const source = path.join(original, 'GEMINI.md');
      const target = path.join(lab, 'GEMINI.md');
      fs.unlinkSync(source);
      fs.mkdirSync(lab);
      fs.writeFileSync(target, 'local rules');
      const method = stage === 'create link' ? 'symlinkSync' : 'renameSync';
      const originalOperation = fs[method];
      t.mock.method(fs, method, (from, to, ...args) => {
        if (stage === 'create link' ? from === source : to === target && from !== source) {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        }
        return originalOperation(from, to, ...args);
      });
      const errors = [];
      linkSharedConfig(lab, original, { platform: 'win32', log: { info() {}, error: text => errors.push(text) } });
      assert.equal(errors.length, 1);
      assert.equal(fs.readFileSync(target, 'utf8'), 'local rules');
      assert.equal(fs.existsSync(source), false);
      assert.deepEqual(fs.readdirSync(lab).sort(), ['GEMINI.md', 'config', 'skills']);
    });
  }
});

test('creates empty Skills directories but no rules file when neither side has them', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shared-'));
  const original = path.join(root, 'original');
  const lab = path.join(root, 'lab');

  linkSharedConfig(lab, original, { log: quiet });

  assert.deepEqual(fs.readdirSync(path.join(original, 'config', 'skills')), []);
  assert.equal(fs.lstatSync(path.join(lab, 'skills')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(lab, 'config', 'skills')).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(original, 'GEMINI.md')), false);
  assert.equal(fs.existsSync(path.join(lab, 'GEMINI.md')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('new original rules published during startup are never replaced by Lab seeding', t => {
  const { root, original, lab } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(original, 'GEMINI.md');
  const target = path.join(lab, 'GEMINI.md');
  fs.unlinkSync(source);
  fs.mkdirSync(lab);
  fs.writeFileSync(target, 'local rules');
  const link = fs.symlinkSync;
  t.mock.method(fs, 'symlinkSync', (from, to, type) => {
    if (from === source) fs.writeFileSync(source, 'concurrent save');
    return link(from, to, type);
  });
  const errors = [];
  linkSharedConfig(lab, original, { log: { info() {}, error: text => errors.push(text) } });
  assert.equal(errors.length, 1);
  assert.equal(fs.readFileSync(source, 'utf8'), 'concurrent save');
  assert.equal(fs.readFileSync(target, 'utf8'), 'local rules');
});
