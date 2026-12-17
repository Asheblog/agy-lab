'use strict';

// Global rules and Skills carry no account state, so the Lab links them to the original app's
// copies: edits on either side show up in both. History and global MCP have separate opt-in
// sync settings; plugins and config.json stay Lab-only. When the original app has no
// copy yet, the Lab seeds it (moving its own copy there, or creating an empty Skills directory),
// otherwise the two sides would stay apart until the original app happened to create one.
const fs = require('node:fs');
const path = require('node:path');
const { removeEntryNoFollow } = require('./safe-remove.cjs');

const SHARED = [
  { rel: 'GEMINI.md', dir: false },
  { rel: 'skills', dir: true },
  { rel: path.join('config', 'skills'), dir: true },
];

function windowsLinkPath(value) {
  return value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
}

function sameLink(target, source, platform = process.platform) {
  // Compare the stored target so links still count as shared when their destination is missing.
  const link = fs.readlinkSync(target);
  if (platform !== 'win32') return path.resolve(path.dirname(target), link) === path.resolve(source);
  const resolved = path.win32.resolve(path.win32.dirname(target), windowsLinkPath(link));
  return resolved.toLowerCase() === path.win32.resolve(windowsLinkPath(source)).toLowerCase();
}

function freeName(base) {
  let name = base;
  for (let i = 2; fs.lstatSync(name, { throwIfNoEntry: false }); i++) name = `${base}-${i}`;
  return name;
}

function moveInto(from, to, seedRules = false) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (seedRules) {
    // Another app can create the original between the initial check and publication.
    try {
      fs.linkSync(from, to);
    } catch (error) {
      if (!['EXDEV', 'ENOTSUP', 'EPERM'].includes(error.code)) throw error;
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    }
    fs.unlinkSync(from);
    return;
  }
  try {
    fs.renameSync(from, to);
    return;
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
  }
  // Across volumes: copy under a temporary name first, so a failed copy never leaves a partial original.
  const staging = freeName(`${to}.agy-lab-copy`);
  try {
    fs.cpSync(from, staging, { recursive: true, verbatimSymlinks: true });
    fs.renameSync(staging, to);
  } catch (error) {
    removeEntryNoFollow(staging);
    throw error;
  }
  removeEntryNoFollow(from);
}

function linkOne(labDir, originalDir, { rel, dir }, platform) {
  const source = path.join(originalDir, rel);
  const target = path.join(labDir, rel);
  const notes = [];
  let seedFromLab = false;
  const original = fs.lstatSync(source, { throwIfNoEntry: false });
  if (original?.isSymbolicLink() && !fs.existsSync(source)) {
    throw new Error(`the original link target is unavailable: ${source}`);
  }
  if (!original) {
    const current = fs.lstatSync(target, { throwIfNoEntry: false });
    seedFromLab = Boolean(current && !current.isSymbolicLink());
    if (!seedFromLab) {
      if (!dir) return notes;
      fs.mkdirSync(source, { recursive: true });
      notes.push(`created ${source}`);
    }
  }
  const linked = replaceWithLink(target, source, dir, platform, seedFromLab);
  if (seedFromLab) notes.push(`moved the Lab copy to ${source}`);
  if (linked) notes.push(linked.kept ? `linked; previous Lab copy kept at ${linked.kept}` : 'linked');
  return notes;
}

// When the original is missing the existing Lab copy becomes the shared source;
// otherwise the local copy stays beside the new link as *.lab-local.
function replaceWithLink(target, source, dir, platform, seedFromLab = false) {
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  if (current?.isSymbolicLink() && sameLink(target, source, platform)) return null;

  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Create the link beside the target first, so a failed link never leaves the Lab without its copy.
  const pending = freeName(`${target}.agy-lab-link`);
  const type = dir ? (platform === 'win32' ? 'junction' : 'dir') : 'file';
  fs.symlinkSync(source, pending, type);
  let relocated = null;
  try {
    if (current) {
      const destination = seedFromLab ? source : freeName(`${target}.lab-local`);
      moveInto(target, destination, seedFromLab && !dir);
      relocated = destination;
    }
    fs.renameSync(pending, target);
  } catch (error) {
    if (relocated) moveInto(relocated, target);
    throw error;
  } finally {
    if (fs.lstatSync(pending, { throwIfNoEntry: false })) fs.unlinkSync(pending);
  }
  if (current?.isSymbolicLink()) fs.unlinkSync(relocated);
  return { kept: seedFromLab || current?.isSymbolicLink() ? null : relocated };
}

function linkSharedConfig(labDir, originalDir, { platform = process.platform, log = console } = {}) {
  for (const entry of SHARED) {
    try {
      const notes = linkOne(labDir, originalDir, entry, platform);
      if (notes.length) log.info(`[agy-lab] shared ${entry.rel}: ${notes.join('; ')}`);
    } catch (error) {
      log.error(`[agy-lab] could not share ${entry.rel} with the original app: ${error.message}`);
    }
  }
}

module.exports = { linkSharedConfig, replaceWithLink, sameLink };
