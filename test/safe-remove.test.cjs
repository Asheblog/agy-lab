'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeEntryNoFollow } = require('../lab/safe-remove.cjs');

test('removes a tree containing a symlink/junction without touching its target', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-safe-remove-'));
  const target = path.join(root, 'target');
  const tree = path.join(root, 'tree');
  const link = path.join(tree, 'nested', 'link');
  fs.mkdirSync(target);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.writeFileSync(path.join(target, 'keep.txt'), 'do not delete');
  fs.writeFileSync(path.join(tree, 'temp.txt'), 'temp');
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => {
    const linkStat = fs.lstatSync(link, { throwIfNoEntry: false });
    if (linkStat?.isSymbolicLink()) fs.unlinkSync(link);
    fs.rmSync(root, { recursive: true, force: true });
  });

  removeEntryNoFollow(tree);

  assert.equal(fs.existsSync(tree), false);
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'do not delete');
});

test('removes ordinary files and directories, and ignores missing paths', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-safe-remove-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tree = path.join(root, 'tree');
  fs.mkdirSync(path.join(tree, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'file.txt'), 'x');
  fs.writeFileSync(path.join(tree, 'sub', 'nested.txt'), 'y');

  removeEntryNoFollow(tree);
  removeEntryNoFollow(tree);
  assert.equal(fs.existsSync(tree), false);
});
