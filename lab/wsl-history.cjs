'use strict';

// Applies this run's history mode inside a WSL distro, where the language server keeps its own
// conversations and projects. Runs before that server starts.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { HISTORY, activeMode } = require('./history-sync.cjs');

const UNCHANGED = 2;
// A distro that never shared its history has nothing to restore and needs no Python.
const HISTORY_SCRIPT = `source=$1; mode=$2; shift 2; lab="$HOME/.agy-lab/gemini"
if [ "$mode" = separate ]; then
  needs_restore() { [ -L "$1" ] || [ -L "$1.lab-local" ] || [ -e "$1.lab-local" ]; }
  found=
  for name do
    if needs_restore "$lab/agy-lab/$name"; then found=1; break; fi
  done
  [ -n "$found" ] || needs_restore "$lab/config/projects" || exit 0
fi
[ "$source" != missing ] || { echo "此安装包不含 WSL 支持，请使用桌面标准版或 Google 导入版。" >&2; exit 2; }
command -v python3 >/dev/null || { echo "发行版中没有 Python 3，请安装后重新打开工作区。" >&2; exit 2; }
exec python3 -I -c "$source" "$mode" "$@"`;

// Lite packages leave the helper out. An empty argument might not survive wsl.exe and would shift
// the others, so its absence is spelled out.
function helperSource() {
  const file = path.join(__dirname, 'wsl-history.py');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'missing';
}

function applyWslHistory({ wslExe, distro, mode, run = execFile }) {
  const args = ['-d', distro, '--exec', 'sh', '-c', HISTORY_SCRIPT, 'sh', helperSource(), mode, ...HISTORY];
  return new Promise((resolve, reject) => {
    run(wslExe, args, { timeout: 60000, windowsHide: true }, (error, _stdout, stderr) => {
      if (!error) return resolve();
      reject(Object.assign(new Error(stderr?.replaceAll('\0', '').trim() || error.message, { cause: error }), { unchanged: error.code === UNCHANGED }));
    });
  });
}

// A failed sync that changed nothing leaves the distro on Lab's own history, so the workspace can
// open with a warning. Anything else must not start the server on the wrong history; the next
// launch then opens locally, as the host does when WSL setup fails.
async function startWslHistory({ wslExe, distro, mode = activeMode(), run }) {
  try {
    await applyWslHistory({ wslExe, distro, mode, run });
  } catch (error) {
    console.error('[agy-lab] WSL 对话记录与项目未切换：' + error.message);
    const { app, dialog } = require('electron');
    if (mode === 'shared' && error.unchanged) {
      void dialog.showMessageBox({
        type: 'warning', buttons: ['知道了'],
        message: `未能在 ${distro} 中同步对话和项目`,
        detail: `${error.message}\n\n本次保持该发行版原有的对话和项目设置。`,
      });
      return;
    }
    const wsl = require('../wsl');
    wsl.persistWslDistro(path.join(app.getPath('userData'), wsl.WSL_STATE_FILE), '');
    throw new Error(`无法切换 ${distro} 中的对话记录与项目：${error.message}\n下次将打开本机工作区。`, { cause: error });
  }
}

module.exports = { HISTORY_SCRIPT, applyWslHistory, startWslHistory };
