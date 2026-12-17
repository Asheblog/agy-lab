'use strict';

// The language server keeps the history open, so the choice applies on the next start.
function historyNote(mode, active) {
  if (mode === 'projects-only') {
    return active === 'projects-only'
      ? '与原版共用项目，对话保持独立。请勿同时运行两个应用。'
      : '重启后只共享项目，对话保持独立。';
  }
  if (mode !== active) return mode === 'shared'
    ? '重启后同步对话和项目，包括项目权限和启动脚本。' : '重启后恢复 Lab 自己的对话和项目。';
  return mode === 'shared' ? '与原版共用对话和项目，包括项目权限和启动脚本。请勿同时运行两个应用。' : '';
}

function renderHistoryMode({ mode, active }) {
  $('historyMode').value = mode;
  $('historyNote').textContent = historyNote(mode, active);
}

$('historyMode').onchange = () => runBusy('正在保存…', async () => {
  await api.setHistoryMode($('historyMode').value);
  renderHistoryMode(await api.historyMode());
});
api.historyMode().then(renderHistoryMode, reportError);
