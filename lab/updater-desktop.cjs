'use strict';

const fs = require('node:fs');
const path = require('node:path');

const {
  evaluateDesktopUpdate,
  fetchLatestRelease,
  releaseHasLinuxServer,
} = require('./update-core.cjs');
const {
  canWriteTarget,
  createCachedLinuxServerFinder,
  detectTargetPath,
  detectWindowsHostArch,
  ensurePython,
  extractZipSafely,
  findLocalSource,
  fingerprintOfficialSource,
  inspectOfficialSource,
  launchOfficialSource,
  readBuildInfo,
  readUpdaterPrefs,
  requiredLinuxServerArches,
  writeUpdaterPrefs,
} = require('./updater-source.cjs');
const {
  OFFICIAL_WATCH_INTERVAL_MS,
  OFFICIAL_WATCH_SETTLE_CHECKS,
  OFFICIAL_WATCH_TIMEOUT_MS,
  createOfficialSourceWatcher,
} = require('./updater-watch.cjs');
const { resolveProxyForUrl } = require('./proxy-transport.cjs');
const {
  consumeSwapResult,
  createElectronFetch,
  launchSwapHelper,
  prepareSwapPlan,
  removeIfExists,
  runUpdateBuild,
  stageSwapHelper,
  updaterDir,
} = require('./updater-swap.cjs');
const { createDesktopBuildRunner } = require('./updater-build.cjs');
const {
  UpdateState,
  createNativeDialogs,
  displayTargetVersion,
  menuLabelFor,
} = require('./updater-ui.cjs');

const INITIAL_CHECK_DELAY_MS = 10000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const MENU_ITEM_ID = 'agy-lab-check-for-updates';

function createDesktopUpdater(deps) {
  const {
    labDir = __dirname,
    platform = process.platform,
    getUserData,
    getAppPath,
    getExecPath = () => process.execPath,
    getAppVersion = () => '0.0.0',
    quitApp,
    prepareQuit = () => {},
    fetchImpl,
    resolveProxy,
    syncMenu = () => {},
    dialogs,
    allowLoopback = false,
    manifestUrl,
    apiUrl,
    releasesListUrl,
    initialDelayMs = INITIAL_CHECK_DELAY_MS,
    checkIntervalMs = CHECK_INTERVAL_MS,
    buildRunner = runUpdateBuild,
    pythonEnsurer = ensurePython,
    zipExtractor = extractZipSafely,
    sourceFinder = findLocalSource,
    sourceInspector = inspectOfficialSource,
    sourceFingerprint = fingerprintOfficialSource,
    cachedServerFinder = createCachedLinuxServerFinder(),
    windowsHostArch = detectWindowsHostArch,
    officialLauncher = launchOfficialSource,
    watchIntervalMs = OFFICIAL_WATCH_INTERVAL_MS,
    watchTimeoutMs = OFFICIAL_WATCH_TIMEOUT_MS,
    watchSettleChecks = OFFICIAL_WATCH_SETTLE_CHECKS,
    targetDetector = detectTargetPath,
    targetWriteCheck = canWriteTarget,
    swapLauncher = launchSwapHelper,
  } = deps;

  let hostBroadcast = () => {};
  let hostGetLastState = () => ({ type: UpdateState.Idle });
  let initialized = false;
  let headlessMode = false;
  let periodicTimer = null;
  let activeOperation = null;
  let cancelPrompt = null;
  let pendingOfficialUpgrade = null;
  let activeController = null;
  let latestEvaluation = null;
  let readyBuild = null;
  let installingUpdate = false;

  const cacheDirectory = () => path.join(getUserData(), 'updater-cache');
  const canLaunchOfficial = platform === 'darwin';
  const prepareBuild = createDesktopBuildRunner({
    platform, labDir, fetchImpl, allowLoopback, pythonEnsurer, zipExtractor, resolveProxy, buildRunner, targetWriteCheck,
  });
  const officialWatcher = createOfficialSourceWatcher({
    platform,
    sourceInspector,
    sourceFingerprint,
    intervalMs: watchIntervalMs,
    timeoutMs: watchTimeoutMs,
    settleChecks: watchSettleChecks,
  });
  const syncMenuState = (state = hostGetLastState()) => {
    const watch = officialWatcher.getState();
    syncMenu(menuLabelFor(state, { waitingTargetAg: watch?.targetAg || null }));
  };
  const emitState = state => {
    hostBroadcast(state);
    syncMenuState(state);
  };

  async function evaluateWithSource(release, localSource) {
    const buildInfo = readBuildInfo(labDir);
    const wslArch = buildInfo.platform === 'win32' && buildInfo.wsl
      ? windowsHostArch() || buildInfo.arch : null;
    const neededArches = requiredLinuxServerArches(buildInfo, labDir, release, localSource?.version || null, wslArch);
    const needsCompanionLinuxServer = buildInfo.platform === 'linux' && neededArches.length > 0;
    const targetVersion = localSource?.version;
    const archesToCheck = buildInfo.platform === 'linux' ? neededArches : ['x64', 'arm64'];
    const cachedLinuxServerArches = targetVersion && neededArches.length > 0
      ? (await Promise.all(archesToCheck.map(async arch =>
        await cachedServerFinder(cacheDirectory(), targetVersion, arch) ? arch : null))).filter(Boolean)
      : [];
    const missingArches = neededArches.filter(arch => !cachedLinuxServerArches.includes(arch));
    const hasManifestServers = Boolean(release?.sshServerVersion || release?.sshServerArm64Version);
    // Lite suffices when the release cannot supply any uncached desired architecture.
    const hasCachedLinuxServer = Boolean(
      localSource && neededArches.length > 0 &&
      missingArches.every(arch => hasManifestServers && !releaseHasLinuxServer(release, arch, localSource.version)),
    );
    const hasLocalGoogleOAuth = fs.existsSync(path.join(labDir, 'google-oauth-client.json'));
    const evaluation = evaluateDesktopUpdate({
      buildInfo, release, localSource, hasCachedLinuxServer, cachedLinuxServerArches,
      hasLocalGoogleOAuth, needsCompanionLinuxServer, wslArch,
    });
    return { ...evaluation, buildInfo, localSource };
  }

  function emitAvailable(evaluation) {
    emitState({
      type: UpdateState.Downloaded,
      update: { version: displayTargetVersion(evaluation, { includeOfficialUpgrade: true }) },
    });
  }

  function dispatchPendingOfficialUpgrade() {
    if (!pendingOfficialUpgrade || activeOperation || cancelPrompt) return;
    const { inspected, evaluation } = pendingOfficialUpgrade;
    pendingOfficialUpgrade = null;
    void runOperation(() => handleOfficialUpgraded(inspected, evaluation), { isManual: true });
  }

  function requestBuildCancellation() {
    if (cancelPrompt) return cancelPrompt;
    const controller = activeController;
    cancelPrompt = Promise.resolve().then(async () => {
      if (await dialogs.promptCancelInProgress(hostGetLastState())) controller.abort();
    }).catch(error => {
      console.error('[agy-lab:updater] 无法确认是否取消更新:', error.message);
    }).finally(() => {
      cancelPrompt = null;
      dispatchPendingOfficialUpgrade();
    });
    return cancelPrompt;
  }

  function runOperation(run, { isManual = false, cancelBuild = isManual, isBackgroundCheck = false } = {}) {
    if (headlessMode) return;
    if (activeOperation || cancelPrompt) {
      if (cancelBuild && activeController) return requestBuildCancellation();
      if (isManual && activeOperation?.isBackgroundCheck) {
        activeOperation.manual ||= activeOperation.promise.then(() => runOperation(run, { isManual, cancelBuild }));
        return activeOperation.manual;
      }
      return activeOperation?.promise || cancelPrompt;
    }
    const operation = { isBackgroundCheck };
    activeOperation = operation;
    operation.promise = Promise.resolve().then(run).catch(async error => {
      console.error('[agy-lab:updater] 更新操作失败:', error.message);
      if (isManual) {
        try { await dialogs.showCheckError(error.message); }
        catch (dialogError) { console.error('[agy-lab:updater] 无法显示更新错误:', dialogError.message); }
      }
    }).finally(() => {
      activeOperation = null;
      dispatchPendingOfficialUpgrade();
    });
    return operation.promise;
  }

  async function launchOfficialWithFeedback(sourcePath) {
    if (!canLaunchOfficial) return;
    try {
      await officialLauncher(sourcePath, platform);
    } catch (error) {
      console.error('[agy-lab:updater] 无法打开原版 Antigravity:', error.message);
      await dialogs.showWarning('无法打开原版 Antigravity', '请手动打开原版 Antigravity 完成更新，Lab 会继续等待。', `${sourcePath}\n${error.message}`);
    }
  }

  async function handleWaitingPrompt() {
    const watch = officialWatcher.getState();
    if (!watch) return;
    const action = await dialogs.promptWaitingOfficialUpdate(watch, { canLaunchOfficial });
    if (!officialWatcher.isActive()) return;
    if (action === 'relaunch') {
      await launchOfficialWithFeedback(watch.sourcePath);
    } else if (action === 'stop') {
      stopOfficialWatch();
    }
  }

  async function resolveValidTarget(release) {
    const target = targetDetector({ platform, appPath: getAppPath(), execPath: getExecPath() });
    if (!target) {
      await dialogs.showManualRequired(release, '无法识别当前 Antigravity Lab 的安装位置，请从发布页手动更新。');
      return null;
    }
    if (target.translocated) {
      await dialogs.showWarning('无法在临时位置更新', '请先将 Antigravity Lab.app 移动到「应用程序」目录后再更新。');
      return null;
    }
    return target;
  }

  async function reportUnavailableEvaluation(evaluation) {
    emitState({ type: UpdateState.Idle });
    if (evaluation.status === 'source-unsupported') {
      await dialogs.showSourceUnsupported(evaluation);
    } else if (evaluation.status === 'source-downgrade') {
      if (dialogs.showSourceDowngrade) await dialogs.showSourceDowngrade(evaluation);
      else await dialogs.showManualRequired(evaluation.release, `本机原版 Antigravity ${evaluation.localAntigravityVersion} 低于已安装的 ${evaluation.currentAg}。`);
    } else if (evaluation.status === 'source-arch-mismatch') {
      if (dialogs.showSourceArchMismatch) await dialogs.showSourceArchMismatch(evaluation);
      else await dialogs.showManualRequired(evaluation.release, `本机原版 Antigravity 为 ${evaluation.sourceArch}，与当前 Antigravity Lab（${evaluation.currentArch}）架构不一致。`);
    } else if (evaluation.status === 'manual-required' || evaluation.status === 'asset-missing') {
      await dialogs.showManualRequired(evaluation.release);
    }
  }

  async function handleOfficialUpgraded(inspected, prevEvaluation) {
    const refreshed = await evaluateWithSource(prevEvaluation.release, inspected);
    latestEvaluation = refreshed;
    if (refreshed.status === 'update-available') {
      emitAvailable(refreshed);
      await applyEvaluation({ skipConfirm: true });
      return;
    }
    await reportUnavailableEvaluation(refreshed);
  }

  async function startOfficialUpgradeFlow(evaluation) {
    if (!await resolveValidTarget(evaluation.release)) return;
    const sourcePath = evaluation.localSource.path;
    officialWatcher.start({
      sourcePath,
      initialVersion: evaluation.localSource.version,
      targetAg: evaluation.latestSupportedAg,
      evaluation,
      onDetected: (inspected, watchedEvaluation) => {
        // A poll may finish inside the currently running manual check. Relay only after it releases the operation.
        pendingOfficialUpgrade = { inspected, evaluation: watchedEvaluation };
        dispatchPendingOfficialUpgrade();
      },
      onTimeout: () => syncMenuState(),
    });
    syncMenuState();
    await launchOfficialWithFeedback(sourcePath);
  }

  async function performCheck({ isManual }) {
    if (readyBuild) {
      if (isManual && await dialogs.promptReadyRestart(readyBuild.displayVersion)) await installReadyBuild();
      return latestEvaluation;
    }
    if (officialWatcher.isActive()) {
      if (!isManual) return latestEvaluation;
      const { detected } = await officialWatcher.checkNow();
      if (!detected && officialWatcher.isActive()) await handleWaitingPrompt();
      return latestEvaluation;
    }
    return runCheck({ isManual });
  }

  async function runCheck({ isManual, allowSourcePickRetry = true }) {
    const prev = hostGetLastState();
    try {
      const userData = getUserData();
      const prefs = readUpdaterPrefs(userData);
      emitState({ type: UpdateState.CheckingForUpdates });
      const includePrerelease = process.env.AGY_LAB_UPDATE_PRERELEASE === '1' || Boolean(prefs.includePrerelease);
      const release = await fetchLatestRelease({
        fetchImpl, manifestUrl, apiUrl, releasesListUrl, includePrerelease, allowLoopback,
      });
      const buildInfo = readBuildInfo(labDir);
      const localSource = await sourceFinder({
        savedSourcePath: prefs.sourcePath,
        platform,
        expectedArch: buildInfo.arch,
        minimumVersion: buildInfo.antigravityVersion,
        supportedVersions: release.supportedAntigravity?.[`${buildInfo.platform}-${buildInfo.arch}`],
      });
      const evaluation = await evaluateWithSource(release, localSource);
      latestEvaluation = evaluation;

      if (evaluation.status === 'update-available') {
        emitAvailable(evaluation);
        if (isManual) await applyEvaluation();
        return latestEvaluation;
      }

      if (!isManual || headlessMode) {
        emitState({ type: UpdateState.Idle });
        return latestEvaluation;
      }
      if (evaluation.status === 'up-to-date') {
        emitState({ type: UpdateState.Idle });
        if (evaluation.officialUpdateAvailable && localSource?.path) {
          const choice = await dialogs.promptOfficialUpgrade(evaluation, { canLaunchOfficial });
          if (choice === 'launch-official') await startOfficialUpgradeFlow(evaluation);
        } else {
          await dialogs.showUpToDate(evaluation.buildInfo);
        }
      } else if (evaluation.status === 'source-missing') {
        emitState({ type: UpdateState.Idle });
        if (await dialogs.promptSourceMissing(release)) {
          const picked = await dialogs.pickOfficialSource(platform);
          if (picked) {
            const inspected = await sourceInspector(picked, platform);
            if (!inspected) await dialogs.showInvalidSource();
            else {
              writeUpdaterPrefs(userData, { sourcePath: inspected.path });
              if (allowSourcePickRetry) {
                return runCheck({ isManual: true, allowSourcePickRetry: false });
              }
            }
          }
        }
      } else {
        await reportUnavailableEvaluation(evaluation);
      }
      return latestEvaluation;
    } catch (error) {
      console.error('[agy-lab:updater] 检查更新失败:', error.message);
      emitState(prev?.type === UpdateState.Downloaded ? prev : { type: UpdateState.Idle });
      if (isManual && !headlessMode) await dialogs.showCheckError(error.message);
      return null;
    }
  }

  function applyUpdate(options) {
    return runOperation(() => performApply(options), { isManual: true });
  }

  async function performApply(options) {
    if (readyBuild || officialWatcher.isActive() || latestEvaluation?.status !== 'update-available') {
      return performCheck({ isManual: true });
    }
    return applyEvaluation(options);
  }

  async function applyEvaluation({ forceEnglish = false, skipConfirm = false } = {}) {
    if (!forceEnglish && !skipConfirm && latestEvaluation.officialUpdateAvailable) {
      const sourcePath = latestEvaluation.localSource.path;
      const freshSource = await sourceInspector(sourcePath, platform);
      if (freshSource?.path === sourcePath &&
          (freshSource.version !== latestEvaluation.localSource.version || freshSource.arch !== latestEvaluation.localSource.arch)) {
        latestEvaluation = await evaluateWithSource(latestEvaluation.release, freshSource);
        if (latestEvaluation.status !== 'update-available') {
          await reportUnavailableEvaluation(latestEvaluation);
          return;
        }
        emitAvailable(latestEvaluation);
      }
    }

    const evaluation = latestEvaluation;
    const { buildInfo, release } = evaluation;
    const target = await resolveValidTarget(release);
    if (!target) return;

    let confirmed = Boolean(forceEnglish || skipConfirm);
    if (!forceEnglish && evaluation.officialUpdateAvailable) {
      if (!skipConfirm || !evaluation.canUpdateLabOnly) {
        const choice = await dialogs.promptOfficialUpgrade(evaluation, { canLaunchOfficial });
        if (choice === 'launch-official') {
          await startOfficialUpgradeFlow(evaluation);
          return;
        }
        if (choice !== 'lab-only' || !evaluation.canUpdateLabOnly) return;
        confirmed = true;
      }
    }

    if (evaluation.sourceSupported === false) {
      return;
    }
    if (evaluation.sshServerMismatch) {
      const bundledVersion = release.sshServerVersion || release.sshServerArm64Version;
      const detail = evaluation.wslArch
        ? `缺少与本机原版 ${evaluation.targetAg} 匹配的 Linux ${evaluation.wslArch} 语言服务，无法保留 WSL。请前往发布页手动安装。`
        : `当前发布包内置的 Linux 语言服务为 ${bundledVersion}，与本机原版 ${evaluation.targetAg} 不匹配。请先更新原版 Antigravity，或前往发布页手动安装。`;
      await dialogs.showManualRequired(release, detail);
      return;
    }

    let useZh = forceEnglish ? false : Boolean(buildInfo.zh);
    let usePowertools = forceEnglish ? false : (!useZh && Boolean(buildInfo.powertools));
    if (!forceEnglish) {
      if (evaluation.zhIncompatible) {
        if (!await dialogs.promptZhIncompatible(evaluation)) return;
        useZh = false;
      } else if (evaluation.powertoolsIncompatible) {
        if (!await dialogs.promptPowertoolsIncompatible(evaluation)) return;
        usePowertools = false;
      } else if (!confirmed && !await dialogs.promptConfirmUpdate(evaluation)) {
        return;
      }
    }

    const retryEnglish = await runDownloadAndBuild({ evaluation, target, useZh, usePowertools });
    if (retryEnglish) await applyEvaluation({ forceEnglish: true });
  }

  async function runDownloadAndBuild({ evaluation, target, useZh, usePowertools }) {
    const controller = new AbortController();
    const versionLabel = displayTargetVersion(evaluation);
    let logPath, staged;
    try {
      activeController = controller;
      emitState({ type: UpdateState.Downloading, update: { version: versionLabel } });
      try {
        staged = await prepareBuild({
          evaluation, target, useZh, usePowertools, controller,
          userData: getUserData(), cacheDir: cacheDirectory(),
          onLogOpened: file => { logPath = file; },
          onBuilding: () => emitState({ type: UpdateState.Updating, update: { version: versionLabel } }),
        });
      } finally {
        activeController = null;
      }
      if (!staged.writableTarget) {
        emitState({ type: UpdateState.Idle });
        await dialogs.showManualStaged(versionLabel, target.path, staged.stagedPath);
        return false;
      }

      readyBuild = {
        ...staged,
        targetPath: target.path,
        relaunchPath: target.relaunch,
        fromVersion: evaluation.currentLab,
        toVersion: evaluation.targetLab,
        displayVersion: versionLabel,
      };
      emitState({ type: UpdateState.Ready, update: { version: versionLabel } });
      return false;
    } catch (error) {
      activeController = null;
      readyBuild = null;
      if (staged) removeIfExists(staged.stagingRoot);
      emitAvailable(evaluation);
      if (controller.signal.reason?.name === 'AbortError') return false;
      if (useZh && /not compatible with the Chinese UI/i.test(error.message)) {
        return dialogs.promptZhIncompatible(evaluation);
      }
      if (usePowertools && /not compatible with Agy Powertools/i.test(error.message)) {
        return dialogs.promptPowertoolsIncompatible(evaluation);
      }
      console.error('[agy-lab:updater] 更新失败:', error.message);
      await dialogs.showBuildError(error.message, logPath);
      return false;
    }
  }

  function quitAndInstall() {
    return runOperation(installReadyBuild);
  }

  async function installReadyBuild() {
    if (headlessMode || !readyBuild || installingUpdate) return;
    installingUpdate = true;
    const planInput = readyBuild;
    try {
      const userData = getUserData();
      const helperPath = stageSwapHelper(userData, path.join(labDir, 'updater-swap.py'));
      const { planPath, logPath } = prepareSwapPlan({
        userData,
        targetPath: planInput.targetPath,
        stagedPath: planInput.stagedPath,
        stagingRoot: planInput.stagingRoot,
        relaunchPath: planInput.relaunchPath,
        fromVersion: planInput.fromVersion,
        toVersion: planInput.toVersion,
        pythonCmd: planInput.pythonCmd,
        helperPath,
        platform,
      });
      try { prepareQuit(); } catch { /* ignore */ }
      await swapLauncher({
        pythonCmd: planInput.pythonCmd,
        helperPath,
        planPath,
        workDir: updaterDir(userData),
        logPath,
      });
      quitApp();
    } catch (error) {
      installingUpdate = false;
      console.error('[agy-lab:updater] 无法启动替换助手:', error.message);
      await dialogs.showWarning('重启更新失败', '无法启动更新替换进程', error.message);
    }
  }

  function startPeriodicChecks() {
    if (periodicTimer) return;
    void checkForUpdates();
    periodicTimer = setInterval(() => void checkForUpdates(), checkIntervalMs);
    periodicTimer.unref?.();
  }

  function stopPeriodicChecks() {
    if (!periodicTimer) return;
    clearInterval(periodicTimer);
    periodicTimer = null;
  }

  function stopOfficialWatch() {
    officialWatcher.stop();
    pendingOfficialUpgrade = null;
    syncMenuState();
  }

  function dispose() {
    stopPeriodicChecks();
    officialWatcher.stop();
    pendingOfficialUpgrade = null;
    if (readyBuild && !installingUpdate) removeIfExists(readyBuild.stagingRoot);
  }

  function reportPreviousSwapResult() {
    const userData = getUserData();
    const target = targetDetector({ platform, appPath: getAppPath(), execPath: getExecPath() });
    const previous = consumeSwapResult(userData, target?.translocated ? null : target?.path, platform);
    if (previous && previous.status !== 'succeeded' && !headlessMode) {
      void dialogs.showPreviousSwapFailure(previous);
    }
  }

  function initAutoUpdater(isHeadless, settingsService, hooks = {}) {
    headlessMode = Boolean(isHeadless);
    if (typeof hooks.broadcastState === 'function') hostBroadcast = hooks.broadcastState;
    if (typeof hooks.getLastState === 'function') hostGetLastState = hooks.getLastState;
    if (initialized) return;
    initialized = true;
    if (headlessMode) return;
    reportPreviousSwapResult();

    const timer = setTimeout(async () => {
      try {
        const enabled = settingsService?.getSetting
          ? await settingsService.getSetting('autoCheckForUpdates')
          : true;
        if (enabled !== false) startPeriodicChecks();
      } catch {
        startPeriodicChecks();
      }
    }, initialDelayMs);
    timer.unref?.();

    settingsService?.onSettingChanged?.('autoCheckForUpdates', enabled => {
      if (enabled) startPeriodicChecks();
      else stopPeriodicChecks();
    });
  }

  function checkForUpdates(isManual = false) {
    if (!isManual && (readyBuild || officialWatcher.isActive())) return Promise.resolve(latestEvaluation);
    return runOperation(() => performCheck({ isManual }), { isManual, isBackgroundCheck: !isManual });
  }

  function handleMenuClick() {
    void runOperation(() => (readyBuild ? installReadyBuild() : performApply()), { isManual: true });
  }

  function getHostUpdateStatus() {
    const buildInfo = readBuildInfo(labDir);
    const currentVersion = buildInfo.labVersion || getAppVersion();
    const state = hostGetLastState();
    const pending = state?.type === UpdateState.Downloaded
      || state?.type === UpdateState.Downloading
      || state?.type === UpdateState.Updating
      || state?.type === UpdateState.Ready;
    const knownVersion = state?.update?.version;
    return {
      currentVersion,
      latestVersion: pending && knownVersion ? knownVersion : currentVersion,
      updateAvailable: Boolean(pending && knownVersion),
    };
  }

  function applyHostUpdate() {
    if (officialWatcher.isActive()) {
      void checkForUpdates(true);
      return true;
    }
    const state = hostGetLastState();
    if (state?.type === UpdateState.Ready) {
      void quitAndInstall();
      return true;
    }
    if (state?.type === UpdateState.Downloaded || state?.type === UpdateState.CheckingForUpdates) {
      void applyUpdate();
      return true;
    }
    if (state?.type === UpdateState.Downloading || state?.type === UpdateState.Updating) {
      return true;
    }
    checkForUpdates(false);
    return true;
  }

  return {
    applyHostUpdate,
    applyUpdate,
    checkForUpdates,
    dispose,
    getHostUpdateStatus,
    handleMenuClick,
    initAutoUpdater,
    quitAndInstall,
    stopOfficialWatch,
    stopPeriodicChecks,
  };
}

let desktopSingleton;
function getDesktopSingleton() {
  if (desktopSingleton) return desktopSingleton;
  const { app, dialog, Menu, net, shell } = require('electron');
  const getParentWindow = () => {
    try {
      const { getFocusedHubWindow, getHubWindows } = require('../utils');
      return getFocusedHubWindow?.() ?? getHubWindows?.()?.[0];
    } catch {
      return undefined;
    }
  };
  desktopSingleton = createDesktopUpdater({
    getUserData: () => app.getPath('userData'),
    getAppPath: () => app.getAppPath(),
    getAppVersion: () => app.getVersion(),
    quitApp: () => app.quit(),
    prepareQuit: () => {
      try {
        require('../utils').setShowQuitConfirmation?.(false);
      } catch { /* ignore */ }
    },
    fetchImpl: createElectronFetch(net),
    resolveProxy: resolveProxyForUrl,
    syncMenu: ({ label, enabled }) => {
      try {
        const item = Menu.getApplicationMenu()?.getMenuItemById(MENU_ITEM_ID);
        if (item) {
          item.label = label;
          item.enabled = enabled;
        }
      } catch { /* ignore */ }
    },
    dialogs: createNativeDialogs({ dialog, shell, getParentWindow }),
  });
  app.once('will-quit', () => desktopSingleton.dispose());
  return desktopSingleton;
}

module.exports = {
  MENU_ITEM_ID,
  UpdateState,
  createDesktopUpdater,
  initAutoUpdater: (...args) => getDesktopSingleton().initAutoUpdater(...args),
  checkForUpdates: (...args) => getDesktopSingleton().checkForUpdates(...args),
  applyUpdate: (...args) => getDesktopSingleton().applyUpdate(...args),
  quitAndInstall: (...args) => getDesktopSingleton().quitAndInstall(...args),
  getHostUpdateStatus: (...args) => getDesktopSingleton().getHostUpdateStatus(...args),
  applyHostUpdate: (...args) => getDesktopSingleton().applyHostUpdate(...args),
  handleMenuClick: (...args) => getDesktopSingleton().handleMenuClick(...args),
};
