'use strict';

const { compareVersions, formatBytes, isAllowedReleasePage } = require('./update-core.cjs');

const UpdateState = Object.freeze({
  Idle: 'idle',
  CheckingForUpdates: 'checking for updates',
  Downloading: 'downloading',
  Downloaded: 'downloaded',
  Updating: 'updating',
  Ready: 'ready',
});

function displayTargetVersion(evaluation, { includeOfficialUpgrade = false } = {}) {
  if (!evaluation) return '';
  const ag = includeOfficialUpgrade && evaluation.officialUpdateAvailable && evaluation.latestSupportedAg
    ? evaluation.latestSupportedAg
    : evaluation.targetAg;
  if (ag && ag !== evaluation.currentAg) {
    return `v${evaluation.targetLab} / ${ag}`;
  }
  return `v${evaluation.targetLab}`;
}

function menuLabelFor(state, { waitingTargetAg = null } = {}) {
  if (waitingTargetAg) {
    return { label: `等待原版升级 (${waitingTargetAg})…`, enabled: true };
  }
  const version = state?.update?.version;
  switch (state?.type) {
    case UpdateState.CheckingForUpdates:
      return { label: '正在检查更新…', enabled: false };
    case UpdateState.Downloaded:
      return { label: version ? `安装更新 (${version})…` : '安装更新…', enabled: true };
    case UpdateState.Downloading:
      return { label: '正在下载更新…', enabled: true };
    case UpdateState.Updating:
      return { label: '正在构建更新…', enabled: true };
    case UpdateState.Ready:
      return { label: version ? `重启以更新 (${version})` : '重启以更新', enabled: true };
    default:
      return { label: '检查更新…', enabled: true };
  }
}

function formatReleaseSummary(notes) {
  if (!notes) return '';
  const lines = notes.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const trimmed = lines.slice(0, 6).join('\n');
  return trimmed.length > 360 ? `${trimmed.slice(0, 357)}…` : trimmed;
}

function createNativeDialogs({ dialog, shell, getParentWindow }) {
  const show = options => {
    const parent = getParentWindow?.();
    return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
  };
  const openRelease = url => {
    if (url && isAllowedReleasePage(url)) void shell.openExternal(url);
  };

  return {
    openRelease,
    showUpToDate(buildInfo) {
      const ag = buildInfo.antigravityVersion ? ` · Antigravity ${buildInfo.antigravityVersion}` : '';
      return show({
        type: 'info',
        title: '检查更新',
        message: '当前已是最新版本',
        detail: `AGY Lab v${buildInfo.labVersion}${ag}`,
        buttons: ['确定'],
      });
    },
    async promptSourceMissing(release) {
      const { response } = await show({
        type: 'info',
        title: '发现新版本',
        message: `发现 AGY Lab v${release.labVersion}，但未找到本机原版 Antigravity`,
        detail: '更新需要从已安装的官方原版重建副本。请选择原版 Antigravity 目录。',
        buttons: ['选择原版目录…', '取消'],
        defaultId: 0,
        cancelId: 1,
      });
      return response === 0;
    },
    async pickOfficialSource(platform) {
      const isMac = platform === 'darwin';
      const result = await dialog.showOpenDialog(getParentWindow?.(), {
        title: '选择原版 Antigravity',
        properties: isMac ? ['openFile'] : ['openDirectory'],
        filters: isMac ? [{ name: '应用程序', extensions: ['app'] }] : undefined,
      });
      return result.canceled || !result.filePaths.length ? null : result.filePaths[0];
    },
    showInvalidSource() {
      return show({
        type: 'warning',
        title: '无法识别原版 Antigravity',
        message: '所选路径不是有效的官方 Antigravity 应用目录。',
        buttons: ['确定'],
      });
    },
    async showSourceUnsupported(evaluation) {
      const { response } = await show({
        type: 'info',
        title: '暂缓更新',
        message: `本机原版 Antigravity ${evaluation.localAntigravityVersion} 暂未适配`,
        detail: `当前最新 AGY Lab v${evaluation.release.labVersion} 尚未支持原版 ${evaluation.localAntigravityVersion}。现有 Antigravity Lab 不受影响，请等待适配后再更新。`,
        buttons: ['查看发布说明', '确定'],
        defaultId: 1,
        cancelId: 1,
      });
      if (response === 0) openRelease(evaluation.release.releaseUrl);
    },
    showSourceDowngrade({ currentAg, localAntigravityVersion }) {
      return show({
        type: 'warning',
        title: '已暂停更新',
        message: `本机原版 Antigravity ${localAntigravityVersion} 低于当前 Lab 使用的 ${currentAg}`,
        detail: `更新会导致内核降级。请先将原版更新到 Lab 支持的 ${currentAg} 或更高版本，再检查更新。`,
        buttons: ['确定'],
      });
    },
    async showSourceArchMismatch(evaluation) {
      const { response } = await show({
        type: 'warning',
        title: '原版架构不匹配',
        message: `本机原版 Antigravity 为 ${evaluation.sourceArch}，与当前 Antigravity Lab（${evaluation.currentArch}）不一致`,
        detail: '为避免跨架构覆盖当前安装，内置更新已暂停。请安装同架构的原版 Antigravity，或前往发布页手动安装对应架构的 Lab。',
        buttons: ['查看发布页', '确定'],
        defaultId: 1,
        cancelId: 1,
      });
      if (response === 0) openRelease(evaluation.release.releaseUrl);
    },
    async showManualRequired(release, detail = '此版本需要从 GitHub Release 下载安装包手动更新。') {
      const { response } = await show({
        type: 'info',
        title: '需要手动更新',
        message: `发现 AGY Lab v${release.labVersion}`,
        detail,
        buttons: ['打开发布页', '取消'],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) openRelease(release.releaseUrl);
    },
    showCheckError(message) {
      return show({
        type: 'error',
        title: '检查更新失败',
        message: '无法获取最新版本信息',
        detail: message,
        buttons: ['确定'],
      });
    },
    async promptCancelInProgress(state) {
      const stageText = state?.type === UpdateState.Downloading ? '正在后台下载更新包…' : '正在后台构建新版本…';
      const { response } = await show({
        type: 'info',
        title: '正在更新',
        message: stageText,
        detail: '完成后标题栏和菜单会提示「重启以更新」，期间可以继续正常使用。',
        buttons: ['继续在后台运行', '取消本次更新'],
        defaultId: 0,
        cancelId: 0,
      });
      return response === 1;
    },
    async promptReadyRestart(displayVersion) {
      const { response } = await show({
        type: 'info',
        title: '更新已就绪',
        message: `AGY Lab ${displayVersion} 已准备好`,
        detail: '重启应用即可完成更新，账号、模型配置与对话记录不受影响。',
        buttons: ['立即重启并更新', '稍后'],
        defaultId: 0,
        cancelId: 1,
      });
      return response === 0;
    },
    async promptConfirmUpdate(evaluation) {
      const sizeText = evaluation.asset?.size ? `下载体积：约 ${formatBytes(evaluation.asset.size)}` : '';
      const summary = formatReleaseSummary(evaluation.release.notes);
      const detail = [
        `当前版本：v${evaluation.currentLab}${evaluation.currentAg ? `（Antigravity ${evaluation.currentAg}）` : ''}`,
        sizeText,
        summary ? `\n${summary}` : '',
      ].filter(Boolean).join('\n');
      const { response } = await show({
        type: 'info',
        title: '更新 Antigravity Lab',
        message: `有可用更新：AGY Lab ${displayTargetVersion(evaluation)}`,
        detail,
        buttons: ['下载并更新', '查看发布说明', '稍后'],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 1) openRelease(evaluation.release.releaseUrl);
      return response === 0;
    },
    async promptOfficialUpgrade(evaluation, { canLaunchOfficial = true } = {}) {
      const latestAg = evaluation.latestSupportedAg;
      const localAg = evaluation.localAntigravityVersion || evaluation.currentAg || '未知';
      const isLabNewer = Boolean(evaluation.targetLab && compareVersions(evaluation.targetLab, evaluation.currentLab) > 0);
      const message = isLabNewer
        ? `新版 Lab 已适配 Antigravity ${latestAg}，你本机原版是 ${localAg}`
        : `当前 AGY Lab v${evaluation.currentLab} 已适配 Antigravity ${latestAg}，你本机原版是 ${localAg}`;
      const summary = isLabNewer ? formatReleaseSummary(evaluation.release?.notes) : '';
      let guidance;
      if (evaluation.sourceDowngrade) {
        guidance = `当前 Lab 使用 Antigravity ${evaluation.currentAg}。为避免内核降级，请先将本机原版升级至 ${latestAg}。`;
      } else if (evaluation.canUpdateLabOnly) {
        guidance = `目标版本：AGY Lab v${evaluation.targetLab}（当前 v${evaluation.currentLab}）`;
      } else if (evaluation.sourceSupported === false) {
        guidance = `新版 AGY Lab v${evaluation.targetLab} 已不再支持原版 ${localAg}，需先升级原版至 ${latestAg}。`;
      } else if (evaluation.sshServerMismatch) {
        const sshVer = evaluation.release?.sshServerVersion || latestAg;
        guidance = `当前版本启用了 SSH/WSL，发布包内置语言服务为 ${sshVer}，需先升级原版至 ${latestAg}。`;
      }
      const action = canLaunchOfficial ? '打开原版 Antigravity 更新' : '我将手动更新原版';
      const instructions = canLaunchOfficial
        ? '请在原版中完成更新，Lab 检测到更新后会自动构建新版本。'
        : `请自行打开你信任的原版 Antigravity 并完成更新。Lab 只监控以下安装：\n${evaluation.localSource?.path || ''}`;
      const uiCompatWarning = evaluation.latestAgZhIncompatible
        ? `注意：新版中文补丁暂未适配 Antigravity ${latestAg}，升级原版后将只能以英文界面构建。`
        : (evaluation.latestAgPowertoolsIncompatible
          ? `注意：新版 Agy Powertools 暂未适配 Antigravity ${latestAg}，升级原版后将只能以英文界面构建。`
          : '');
      const detail = [guidance, instructions, uiCompatWarning, summary ? `\n${summary}` : ''].filter(Boolean).join('\n');
      const buttons = evaluation.canUpdateLabOnly ? [action, '暂不升级原版，仅更新 Lab', '稍后'] : [action, '稍后'];
      const { response } = await show({
        type: 'info',
        title: '更新 Antigravity Lab',
        message,
        detail,
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
      });
      if (response === 0) return 'launch-official';
      if (response === 1 && evaluation.canUpdateLabOnly) return 'lab-only';
      return 'cancel';
    },
    async promptWaitingOfficialUpdate(watchState, { canLaunchOfficial = true } = {}) {
      const current = watchState.observedVersion || watchState.initialVersion || '未知';
      const settling = Boolean(
        watchState.observedVersion && watchState.targetAg &&
        compareVersions(watchState.observedVersion, watchState.targetAg) >= 0,
      );
      const detail = settling
        ? `已检测到本机原版更新至 ${current}，正在确认文件写入稳定，稍后会自动接力构建新版本。`
        : `当前检测到本机原版为 ${current}。请在原版应用中完成更新，Lab 检测到目标版本后会自动构建新版本。\n${watchState.sourcePath || ''}`;
      const buttons = canLaunchOfficial ? ['继续等待', '再次打开原版', '停止等待'] : ['继续等待', '停止等待'];
      const { response } = await show({
        type: 'info',
        title: '正在等待原版更新',
        message: `正在等待本机原版 Antigravity 更新至 ${watchState.targetAg}`,
        detail,
        buttons,
        defaultId: 0,
        cancelId: 0,
      });
      if (canLaunchOfficial && response === 1) return 'relaunch';
      if (response === buttons.length - 1) return 'stop';
      return 'continue';
    },
    async promptZhIncompatible(evaluation) {
      const { response } = await show({
        type: 'warning',
        title: '中文界面暂未适配',
        message: `AGY Lab v${evaluation.release.labVersion} 的中文补丁暂未适配 Antigravity ${evaluation.targetAg}`,
        detail: '可以暂缓更新等待汉化适配，或先以英文界面更新。',
        buttons: ['暂缓更新', '以英文界面更新', '查看发布说明'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response === 2) openRelease(evaluation.release.releaseUrl);
      return response === 1;
    },
    async promptPowertoolsIncompatible(evaluation) {
      const { response } = await show({
        type: 'warning',
        title: 'Agy Powertools 暂未适配',
        message: `AGY Lab v${evaluation.release.labVersion} 内置的 Agy Powertools 暂未适配 Antigravity ${evaluation.targetAg}`,
        detail: '可以暂缓更新等待适配，或先以原版英文界面更新。',
        buttons: ['暂缓更新', '以英文界面更新', '查看发布说明'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response === 2) openRelease(evaluation.release.releaseUrl);
      return response === 1;
    },
    async showManualStaged(displayVersion, targetPath, stagedPath) {
      const { response } = await show({
        type: 'info',
        title: '新版本已构建完成',
        message: `AGY Lab ${displayVersion} 已构建完成，但当前账户无法直接写入安装目录`,
        detail: `请手动关闭当前应用，并将构建好的新版本替换到：\n${targetPath}`,
        buttons: ['在文件管理器中显示', '关闭'],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) shell.showItemInFolder(stagedPath);
    },
    async showBuildError(message, logPath) {
      const { response } = await show({
        type: 'error',
        title: '更新未完成',
        message: '下载或构建新版本时出错，当前应用未受影响',
        detail: message,
        buttons: logPath ? ['查看日志', '关闭'] : ['关闭'],
        defaultId: logPath ? 1 : 0,
        cancelId: logPath ? 1 : 0,
      });
      if (response === 0 && logPath) shell.showItemInFolder(logPath);
    },
    async showPreviousSwapFailure(previous) {
      if (previous.recoveryPath) {
        const { response } = await show({
          type: 'warning',
          title: '上次更新中断',
          message: '请先恢复上次安装，再继续更新。',
          detail: [previous.error, '退出 Lab 后运行以下恢复脚本。它会检查安装记录，恢复旧版或确认新版已安装。',
            previous.recoveryPath].filter(Boolean).join('\n'),
          buttons: ['显示恢复脚本', '关闭'],
          defaultId: 0,
          cancelId: 1,
        });
        if (response === 0) shell.showItemInFolder(previous.recoveryPath);
        return;
      }
      const title = previous.rolledBack ? '更新已回滚' : '上次更新未完成';
      const message = previous.rolledBack
        ? '替换新版本时失败，已自动恢复原版本。'
        : '上次重启替换未完成，现有应用保持原样。';
      const { response } = await show({
        type: 'warning',
        title,
        message,
        detail: previous.error || '',
        buttons: ['查看日志', '关闭'],
        defaultId: 1,
        cancelId: 1,
      });
      if (response === 0 && previous.logPath) shell.showItemInFolder(previous.logPath);
    },
    showWarning(title, message, detail) {
      return show({ type: 'warning', title, message, detail, buttons: ['确定'] });
    },
  };
}

module.exports = {
  UpdateState,
  createNativeDialogs,
  displayTargetVersion,
  formatReleaseSummary,
  menuLabelFor,
};
