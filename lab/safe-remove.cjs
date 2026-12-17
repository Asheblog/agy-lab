'use strict';

// Electron on Windows builds Node with LLVM libc++, whose std::filesystem::remove_all
// treats an NTFS junction (IO_REPARSE_TAG_MOUNT_POINT) as a regular directory. Calling
// fs.rmSync(..., { recursive: true }) on a tree containing a junction can therefore delete
// the junction target's contents. Remove entries without following symbolic links or junctions.
const fs = require('node:fs');
const path = require('node:path');

function removeEntryNoFollow(entryPath) {
  const stat = fs.lstatSync(entryPath, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    try {
      fs.unlinkSync(entryPath);
    } catch (error) {
      if (error.code === 'EPERM' || error.code === 'EISDIR') fs.rmdirSync(entryPath);
      else if (error.code !== 'ENOENT') throw error;
    }
    return;
  }
  if (stat.isDirectory()) {
    for (const child of fs.readdirSync(entryPath)) {
      removeEntryNoFollow(path.join(entryPath, child));
    }
    try {
      fs.rmdirSync(entryPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return;
  }
  try {
    fs.unlinkSync(entryPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

module.exports = { removeEntryNoFollow };
