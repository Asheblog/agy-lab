'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

// Large installer fixtures can exceed argv limits or stall synchronous stdin
// writes. Pass only paths to Python and keep the payload in the test directory.
function createZipWithPython(zipPath, files, prefix = '') {
  const spec = zipPath + '.json';
  fs.writeFileSync(spec, JSON.stringify(files), { flag: 'wx' });
  try {
    execFileSync('python3', ['-c', `
import json, sys, zipfile
from pathlib import Path
entries = json.loads(Path(sys.argv[2]).read_bytes())
with zipfile.ZipFile(sys.argv[1], 'w', compression=zipfile.ZIP_DEFLATED) as archive:
    for name, content in entries.items():
        archive.writestr(sys.argv[3] + name, content)
`, zipPath, spec, prefix], { timeout: 30000 });
  } finally {
    fs.unlinkSync(spec);
  }
}

module.exports = { createZipWithPython };
