// Bundle and adapt WhiteBr1ck/agy-powertools (MIT) into an isolated, zero-protocol-tampering
// AGY Lab build. Usage: node powertools_bundle.mjs <powertools-project> <renderer-main.js> <output-dir>
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REMOVED_LIB_FILES, STUBBED_LIB_MODULES } from './powertools_stubs.mjs';
import { adaptExternalModelBackend, adaptExternalModelFrontend } from './powertools_models.mjs';
import { adaptPricingBackend, adaptPricingFrontend } from './powertools_pricing_adapt.mjs';
import { adaptSpeedCore } from './powertools_speed_adapt.mjs';
import { adaptExternalProgress } from './powertools_progress_adapt.mjs';
import { adaptChatgptQuota } from './powertools_quota_adapt.mjs';
import { adaptOverviewSources } from './powertools_overview_adapt.mjs';
import { adaptLabIntegration } from './powertools_lab_adapt.mjs';
import { adaptRiskyBackend, adaptRiskyFrontend } from './powertools_risky_adapt.mjs';

const REQUIRED_SOURCE_FILES = JSON.parse(readFileSync(new URL('./powertools-required.json', import.meta.url), 'utf8'));

// Core structural signatures checked by lib/native-bindings.js at runtime.
// Failing at build time catches Antigravity renderer breaks early, matching zh_bundle.mjs.
const RENDERER_MARKERS = [
  'defaultOpen:',
  'matchTriggerWidth:',
  'disableMobileSheet:',
  'startDragTracking:',
  'popover-trigger-element',
  'arrowNavigable:',
  'tooltipPlace:',
  'secondaryAction:',
  'main-row-trigger',
  'sourceTrajectoryStepInfo?.stepIndex',
  'lookupCustomModelInfo',
  'getStepRendererConfig:',
  'onRenameClick:',
  'CascadeConfigSchema',
  'createFileRoute',
  '_dirtyElements',
];

const LAB_DISABLED_SETTINGS = Object.freeze({
  multiAccount: false,
  accountSwitcher: false,
  autoSwitchAccount: false,
  proxyEnabled: false,
  proxyUrl: '',
  macAutoRelaunch: false,
  autoCheckUpdates: false,
  autoInstallUpdates: false,
  externalSubagents: false,
  contextRing: false,
  composerQuota: false,
  syncEnabled: false,
  syncDir: '',
  syncDeviceName: '',
  syncSshHosts: '',
  syncPrivacyMode: false,
  syncSharedQuotaPool: false,
  trustedCompanionAdapters: [],
  includeCliUsage: false,
  includeT3Acp: false,
  includeOrcaAcp: false,
  includeExternalAcp: false,
  extraAcpDirs: [],
  disabledAcpSourceIds: [],
  webdavSyncAccountMeta: false,
});

function replaceOnce(source, expected, replacement, description) {
  const index = source.indexOf(expected);
  if (index < 0 || source.indexOf(expected, index + expected.length) >= 0) {
    throw new Error(`Agy Powertools adaptation anchor mismatch (${description})`);
  }
  return source.slice(0, index) + replacement + source.slice(index + expected.length);
}

async function patchFile(filePath, transform) {
  const original = (await readFile(filePath, 'utf8')).replaceAll('\r\n', '\n');
  await writeFile(filePath, transform(original), 'utf8');
}

function checkRendererCompatibility(rendererSource) {
  const missing = RENDERER_MARKERS.filter(marker => !rendererSource.includes(marker));
  if (!/\bCompactTooltip(?:BaseUi)?\b/.test(rendererSource)) missing.push('CompactTooltip');
  if (missing.length) {
    throw new Error(`Renderer is not compatible with Agy Powertools: ${missing.join(', ')}`);
  }
}

async function copyRuntimeTree(projectDir, outputDir) {
  const excluded = new Set([...REMOVED_LIB_FILES, ...Object.keys(STUBBED_LIB_MODULES)]);
  const libRoot = path.join(projectDir, 'lib');
  await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });
  await cp(libRoot, path.join(outputDir, 'lib'), {
    recursive: true,
    dereference: false,
    filter: src => {
      const base = path.basename(src);
      if (base === '.DS_Store') return false;
      const rel = path.relative(libRoot, src);
      return !(rel && !rel.includes(path.sep) && excluded.has(rel));
    },
  });
  for (const [name, content] of Object.entries(STUBBED_LIB_MODULES)) {
    await writeFile(path.join(outputDir, 'lib', name), content, 'utf8');
  }
  for (const name of ['package.json', 'project.json', 'LICENSE']) {
    const src = path.join(projectDir, name);
    try {
      if ((await stat(src)).isFile()) await cp(src, path.join(outputDir, name));
    } catch (error) {
      if (name !== 'project.json' || error.code !== 'ENOENT') throw error;
    }
  }
  const cssDoc = path.join(projectDir, 'docs', 'CUSTOM_CSS.md');
  try {
    if ((await stat(cssDoc)).isFile()) {
      await mkdir(path.join(outputDir, 'docs'), { recursive: true });
      await cp(cssDoc, path.join(outputDir, 'docs', 'CUSTOM_CSS.md'));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function adaptBackendModules(libDir) {
  await patchFile(path.join(libDir, 'paths.mjs'), src => {
    src = replaceOnce(
      src,
      '  if(env.ANTIGRAVITY_USER_DATA_DIR)return env.ANTIGRAVITY_USER_DATA_DIR;',
      '  if(env.ANTIGRAVITY_USER_DATA_DIR)return env.ANTIGRAVITY_USER_DATA_DIR;\n'
      + '  if(globalThis.__agyLabPowertoolsPaths?.userDataDir)return globalThis.__agyLabPowertoolsPaths.userDataDir;',
      'paths.mjs antigravityUserDataDir',
    );
    return replaceOnce(
      src,
      "export const pluginDataDir=()=>join(homedir(),'.gemini','antigravity','plugin_data','agy-powertools');",
      "export const pluginDataDir=()=>globalThis.__agyLabPowertoolsPaths?.dataDir||join(homedir(),'.gemini','antigravity','plugin_data','agy-powertools');",
      'paths.mjs pluginDataDir',
    );
  });

  await patchFile(path.join(libDir, 'session-parser.mjs'), src => replaceOnce(
    src,
    "export const getAppDataDir = () => process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');",
    "export const getAppDataDir = () => globalThis.__agyLabPowertoolsPaths?.appDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');",
    'session-parser.mjs getAppDataDir',
  ));

  await patchFile(path.join(libDir, 'proxy.mjs'), src => replaceOnce(
    src,
    '    config = readCachedSettingsProxy(settingsPath);',
    '    config = globalThis.__agyLabPowertoolsPaths ? null : readCachedSettingsProxy(settingsPath);',
    'proxy.mjs resolveEffectiveProxyConfig',
  ));

  await patchFile(path.join(libDir, 'settings.mjs'), src => {
    src = replaceOnce(
      src,
      'export function detectSystemLanguage({ locale, env = process.env } = {}) {\n  const candidates = [\n    locale,\n    env?.LC_ALL,',
      'export function detectSystemLanguage({ locale, env = process.env } = {}) {\n  const candidates = [\n    locale,\n    globalThis.__agyLabPowertoolsPaths?.systemLocale,\n    env?.LC_ALL,',
      'settings.mjs detectSystemLanguage systemLocale',
    );
    // Both store versions normalize every read and write, including 2.20.3 backup recovery.
    src = replaceOnce(src, '  let current = DEFAULT_SETTINGS;', '  let current = normalizeSettings({});',
      'settings.mjs initial Lab settings');
    return replaceOnce(src, '  const source = migrateAnimationFps(raw);',
      `  const source = migrateAnimationFps(globalThis.__agyLabPowertoolsPaths
    ? { ...raw, ...${JSON.stringify(LAB_DISABLED_SETTINGS)} } : raw);`,
      'settings.mjs enforce Lab isolation on all inputs');
  });

  await patchFile(path.join(libDir, 'native-host.mjs'), src => {
    src = replaceOnce(
      src,
      'globalThis.__agyBundleHash=${JSON.stringify(bundleHash)};',
      'globalThis.__agyLabManaged=${JSON.stringify(Boolean(globalThis.__agyLabPowertoolsPaths))};\nglobalThis.__agyBundleHash=${JSON.stringify(bundleHash)};',
      'native-host.mjs nativeSource lab flag',
    );
    src = replaceOnce(
      src,
      "export function startNativeIntegration({ parseSessionData = defaultParseSessionData, portFile, dataDir = join(homedir(),'.gemini','antigravity','plugin_data','agy-powertools'), onStatus = console.log, onMissingDebugPort, onDebugPortReady, connect=connectCdp,discover=nativeDeclarations,",
      "export function startNativeIntegration({ parseSessionData = defaultParseSessionData, portFile, listTargets, labMode = false, dataDir = join(homedir(),'.gemini','antigravity','plugin_data','agy-powertools'), onStatus = console.log, onMissingDebugPort, onDebugPortReady, connect=connectCdp,discover=nativeDeclarations,",
      'native-host.mjs startNativeIntegration signature',
    );
    src = replaceOnce(
      src,
      '  const updateComponentSettings = (update, options) => updateInstalledComponentSettings({ home, pluginDir, dataDir }, settings, update, options);\n  let optionalComponentsMigrated = false;',
      '  const updateComponentSettings = (update, options) => labMode ? Promise.resolve(update()) : updateInstalledComponentSettings({ home, pluginDir, dataDir }, settings, update, options);\n  let optionalComponentsMigrated = Boolean(labMode);',
      'native-host.mjs updateComponentSettings',
    );
    src = replaceOnce(
      src,
      "    appDataDirGetter: () => env.ANTIGRAVITY_APP_DATA_DIR || join(resolvedHome, '.gemini', 'antigravity'),\n    settingsGetter: () => settings.get(),\n    quotaTracker: quota,\n    remoteBridge: remote,",
      "    appDataDirGetter: () => globalThis.__agyLabPowertoolsPaths?.appDataDir || env.ANTIGRAVITY_APP_DATA_DIR || join(resolvedHome, '.gemini', 'antigravity'),\n    settingsGetter: () => settings.get(),\n    quotaTracker: quota,\n    remoteBridge: labMode ? null : remote,",
      'native-host.mjs usageSync isolation',
    );
    src = replaceOnce(
      src,
      '  function pollCodexWorkerCompletion() {\n    if (!codexQuotaEnabled() || isRemoteSshEnvironment({ platform, env, wsl })) {',
      '  function pollCodexWorkerCompletion() {\n    if (labMode || !codexQuotaEnabled() || isRemoteSshEnvironment({ platform, env, wsl })) {',
      'native-host.mjs pollCodexWorkerCompletion',
    );
    // The closed renderer cannot rediscover these bindings after either boot path.
    const cleanup = /try\s*\{\s*delete globalThis\.__agyScopeExports;\s*\}\s*catch\s*\{\}/g;
    if (src.match(cleanup)?.length !== 2) throw new Error('Agy Powertools adaptation anchor mismatch (scope cleanup)');
    src = src.replace(cleanup, 'if(!globalThis.__agyLabManaged){try{delete globalThis.__agyScopeExports;}catch{}}');
    const labRpcGuard = `        else if (labMode && typeof request.method === 'string' && /^(?:accounts|proxy|launcher|update|external\\.workers|sync)\\./.test(request.method)) {
          if (request.method === 'update.check' || request.method === 'update.autoCheck') reply = { status: 'current', version: pluginVersion, labManaged: true };
          else if (request.method === 'update.status') reply = { status: 'idle', labManaged: true };
          else if (request.method === 'update.dismiss' || request.method === 'update.localizeNotes') reply = { ok: true, notes: '', labManaged: true };
          else if (request.method === 'update.install') throw new Error('请通过 AGY Lab 内置更新功能检查和安装更新');
          else if (request.method === 'proxy.status') reply = { configured: false, active: false, mismatch: false, reason: 'disabled', isRemoteSsh: false, canRelaunch: false, relaunching: false, labManaged: true };
          else if (request.method.startsWith('proxy.')) reply = { ok: false, labManaged: true, error: 'AGY Lab 不支持 Powertools 独立代理' };
          else if (request.method.startsWith('launcher.')) reply = { ok: false, supported: false, installed: false, labManaged: true };
          else if (request.method === 'accounts.list' || request.method === 'accounts.syncActive') reply = { accounts: [], activeId: '', vaultSupported: false, labManaged: true };
          else if (request.method === 'accounts.autoSwitchCandidate') reply = { candidate: null, candidates: [], cooldownRemainingMs: 0, labManaged: true };
          else if (request.method.startsWith('accounts.')) throw new Error('请在 AGY Lab「账号与模型连接」中管理 Google 账号');
          else if (request.method.startsWith('sync.')) reply = { ok: false, enabled: false, peers: [], labManaged: true };
          else if (request.method === 'external.workers.list' || request.method === 'external.workers.status') reply = { ok: true, enabled: false, active: [], recent: [], workers: [], labManaged: true };
          else reply = { ok: false, enabled: false, labManaged: true, error: '请直接使用 AGY Lab 原生第三方模型与编排功能' };
        }
        else if (labMode && request.method === 'codexQuota.read') {
          reply = { codexQuota: null, labManaged: true };
        }
        else if (labMode && request.method === 'acpSources.list') {
          reply = { ok: true, sources: [], labManaged: true };
        }
        else if (labMode && request.method === 'mods.list') {
          reply = { ok: true, mods: [], catalog: [], labManaged: true };
        }
        else if (request.method === 'state') {`;
    src = replaceOnce(src, "        else if (request.method === 'state') {", labRpcGuard, 'native-host.mjs labMode RPC guard');
    src = replaceOnce(
      src,
      `      const port = Number(readFileSync(activePortFile, 'utf8').split('\\n')[0]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('调试端口不可用');
      let targets;
      let directErr = null;
      if (!usingWslBridge) {`,
      `      let targets;
      if (typeof listTargets === 'function') {
        targets = await listTargets();
      } else {
      const port = Number(readFileSync(activePortFile, 'utf8').split('\\n')[0]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('调试端口不可用');
      let directErr = null;
      if (!usingWslBridge) {`,
      'native-host.mjs poll listTargets start',
    );
    src = replaceOnce(
      src,
      "      if (!Array.isArray(targets)) throw new Error('调试接口返回格式异常');",
      "      }\n      if (!Array.isArray(targets)) throw new Error('调试接口返回格式异常');",
      'native-host.mjs poll listTargets end',
    );
    const oldHubs = '      const hubs = targets.filter(t => isHubTarget(t) || (isLoopbackHttpsPage(t) && clients.get(t.id)?.origin === new URL(t.url).origin));';
    if (src.includes(oldHubs)) {
      return replaceOnce(src, oldHubs,
        '      const hubs = targets.filter(t => (labMode && isLoopbackHttpsPage(t)) || isHubTarget(t) || (isLoopbackHttpsPage(t) && clients.get(t.id)?.origin === new URL(t.url).origin));',
        'native-host.mjs hubs filter');
    }
    return replaceOnce(src,
      '        const matched = matchesHub(target, url) || clients.get(target.id)?.origin === url.origin;',
      '        const matched = labMode || matchesHub(target, url) || clients.get(target.id)?.origin === url.origin;',
      'native-host.mjs hubs filter');
  });
}

async function adaptFrontendModules(libDir) {
  // Keep the runtime resolver in step with the build-time scope bridge.
  await patchFile(path.join(libDir, 'native-bindings.js'), src => {
    src = replaceOnce(src, "v.displayName==='CompactTooltipBaseUi'",
      "v.displayName==='CompactTooltipBaseUi'||v.displayName==='CompactTooltip'", 'native tooltip name');
    return replaceOnce(src, "e.source.includes('See all (')",
      "(e.source.includes('See all (')||(e.source.includes('type:\"show-more\"')&&e.source.includes('chrome.i18n.getMessage(')))",
      'localized sidebar pagination');
  });
  // Gate side-question fork fallback and forced quota refresh behind explicit Lab opt-ins.
  await patchFile(path.join(libDir, 'native-client.js'), src => {
    src = replaceOnce(
      src,
      'const forceRefresh = Boolean(opts?.forceRefresh);',
      'const forceRefresh = (!globalThis.__agyLabManaged || (opts?.__labManualForce === true && globalThis.__agyLabForceQuotaRefresh === true)) && Boolean(opts?.forceRefresh);',
      'native-client.js require explicit manual quota refresh',
    );
    src = replaceOnce(
      src,
      '  async function fork(conversationId, stepIndex = -1, { exact = false, autoRename = true, allowSideQuestionFallback = true } = {}) {',
      `  async function fork(conversationId, stepIndex = -1, { exact = false, autoRename = true, allowSideQuestionFallback = true } = {}) {
    const allowLabSideQuestion = () => !globalThis.__agyLabManaged || (globalThis.__agyPowertools?.settings?.enabled === true && globalThis.__agyPowertools?.settings?.labSideQuestionFork === true);
    if (!allowLabSideQuestion()) allowSideQuestionFallback = false;`,
      'native-client.js gate forkViaSideQuestion fallback',
    );
    return replaceOnce(src,
      "if (!allowSideQuestionFallback || !isSubagentForkError(error) || typeof svc.startCascade !== 'function') throw error;",
      "if (!allowSideQuestionFallback || !allowLabSideQuestion() || !isSubagentForkError(error) || typeof svc.startCascade !== 'function') throw error;",
      'native-client.js recheck fork fallback consent');
  });

  // Hide conflicting, redundant, and risky settings & replace About updater with MIT notice.
  await patchFile(path.join(libDir, 'native-panels.js'), src => {
    src = replaceOnce(
      src,
      "    const SETTINGS_CATS=['general','beams','features','accounts','system','beta'];",
      "    const SETTINGS_CATS=globalThis.__agyLabManaged?['general','lab','beams','features','system']:['general','beams','features','accounts','system','beta'];",
      'native-panels.js SETTINGS_CATS',
    );
    src = replaceOnce(
      src,
      "        ['general',text('常规与外观','General')],",
      "        ['general',text('常规与外观','General')],\n        ...(globalThis.__agyLabManaged?[['lab','AGY Lab']]:[]),",
      'native-panels.js settingsCategories lab tab',
    );
    src = replaceOnce(
      src,
      "        ['accounts',text('账号与网络','Accounts & Proxy')],",
      "        ...(globalThis.__agyLabManaged?[]:[['accounts',text('账号与网络','Accounts & Proxy')]]),",
      'native-panels.js settingsCategories accounts tab',
    );
    src = replaceOnce(
      src,
      "        ['beta',text('高级功能','Advanced')]",
      "        ...(globalThis.__agyLabManaged?[]:[['beta',text('高级功能','Advanced')]])",
      'native-panels.js settingsCategories advanced tab',
    );
    src = replaceOnce(
      src,
      "              render:()=>[toggle('speedStats',text('速度与统计','Speed & statistics'),text('在输入框旁显示生成速度码表，点击查看会话统计详情。','Show the generation speed dial in the composer and click for session telemetry.'))]",
      "              render:()=>[toggle('speedStats',text('速度与统计','Speed & statistics'),globalThis.__agyLabManaged?text('在输入框旁显示速度码表，点击展开会话统计、缓存复用、Orchestrator 与子智能体明细（基础上下文与额度已由原生提供）。','Show the speed dial in the composer; click for session stats, step cache reuse, Orchestrator, and subagent details (basic context & quota are native).'):text('在输入框旁显示生成速度码表，点击查看会话统计详情。','Show the generation speed dial in the composer and click for session telemetry.'))]",
      'native-panels.js speedStats unified description',
    );
    src = replaceOnce(
      src,
      "                      h('div',{className:'pt-muted'},text('切换上下文圆环、速度码表与额度指示器的配色风格；可开启仅显示图标隐藏内联数字。','Choose semantic colors or muted gray for composer indicators; enable Icon only to hide inline numbers.'))),",
      "                      h('div',{className:'pt-muted'},globalThis.__agyLabManaged?text('切换输入框速度码表的配色风格；可开启仅显示图标隐藏内联数字。','Choose semantic colors or muted gray for the composer speed dial; enable Icon only to hide inline numbers.'):text('切换上下文圆环、速度码表与额度指示器的配色风格；可开启仅显示图标隐藏内联数字。','Choose semantic colors or muted gray for composer indicators; enable Icon only to hide inline numbers.'))),",
      'native-panels.js composerIndicatorTone description',
    );
    src = replaceOnce(
      src,
      "                  subToggle('composerIndicatorCompact',text('仅显示图标','Icon only'),text('隐藏输入框底栏圆环、码表与额度的内联数字，仅保留极简图标，点击弹出完整明细。','Hide inline percentages and tok/s labels on composer indicators for a minimal icon-only footer; click to inspect details.'),true))];",
      "                  subToggle('composerIndicatorCompact',text('仅显示图标','Icon only'),globalThis.__agyLabManaged?text('隐藏输入框底栏速度码表的内联数字，仅保留图标，点击弹出完整统计卡片。','Hide the inline tok/s label on the composer speed dial for a minimal icon-only footer; click to inspect details.'):text('隐藏输入框底栏圆环、码表与额度的内联数字，仅保留极简图标，点击弹出完整明细。','Hide inline percentages and tok/s labels on composer indicators for a minimal icon-only footer; click to inspect details.'),true))];",
      'native-panels.js composerIndicatorCompact description',
    );
    src = replaceOnce(
      src,
      '      const aboutSearchTerms=[',
      "      const aboutSearchTerms=globalThis.__agyLabManaged?[text('关于','About'),'About','Agy Powertools','MIT']:[",
      'native-panels.js aboutSearchTerms',
    );
    src = replaceOnce(
      src,
      '    function About(){\n      useData();',
      `    function About(){
      useData();
      if(globalThis.__agyLabManaged){
        const project=env.project||{name:'Agy Powertools'};
        const validUrl=url=>{try{const u=new URL(url);return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}};
        const projectName=validUrl(project.githubUrl)?h('a',{href:project.githubUrl,target:'_blank',rel:'noopener noreferrer','data-testid':'agy-project-link',className:'inline-flex items-center gap-1.5 text-foreground hover:underline rounded-sm focus-visible:outline-2 outline-ring'},project.name,icon('open_in_new',14,{'aria-hidden':true})):h('span',{'data-testid':'agy-project-name'},project.name);
        const labelNode=h('span',{className:'pt-about-head'},projectName,h('span',{className:'pt-about-ver'},'v',h('span',{'data-testid':'agy-about-version'},env.version)));
        const desc=text('已集成于 AGY Lab（MIT 许可）。实验功能默认关闭，可在「实验与风险」中逐项开启。账号与应用更新由 AGY Lab 管理。','Integrated into AGY Lab (MIT License). Experimental features are off by default and can be enabled separately under Experimental & Risky. AGY Lab manages accounts and updates.');
        return section(text('关于','About'),h(TP,null,h(UP,{label:labelNode,description:desc,'data-testid':'agy-setting-row-project'})));
      }`,
      'native-panels.js About Lab attribution',
    );
    src = replaceOnce(
      src,
      `      const fallbackPath=isDefaultTheme
        ?'~/.gemini/antigravity/plugin_data/agy-powertools/custom.css'
        :\`~/.gemini/antigravity/plugin_data/agy-powertools/themes/\${activeTheme}.css\`;`,
      `      const fallbackPath=isDefaultTheme
        ?text('AGY Lab 数据目录中的 powertools/custom.css','powertools/custom.css in the AGY Lab data folder')
        :text(\`AGY Lab 数据目录中的 powertools/themes/\${activeTheme}.css\`,\`powertools/themes/\${activeTheme}.css in the AGY Lab data folder\`);`,
      'native-panels.js customCss path fallback',
    );
    src = replaceOnce(
      src,
      "            'Reference guide (stable DOM selectors, body[data-agy-theme] & --onyx-* variables): ~/.gemini/config/plugins/agy-powertools/docs/CUSTOM_CSS_AGENT.md',\n",
      '',
      'native-panels.js customCss en prompt guide',
    );
    return replaceOnce(
      src,
      "          '选择器速查、主题变量与参考文档：~/.gemini/config/plugins/agy-powertools/docs/CUSTOM_CSS_AGENT.md',\n",
      '',
      'native-panels.js customCss zh prompt guide',
    );
  });

  await patchFile(path.join(libDir, 'native-ui.js'), src => {
    src = replaceOnce(src, "forceSource = 'manual', preferredAutoSwitchGroup = '' } = {}){",
      "forceSource = 'manual', preferredAutoSwitchGroup = '', explicitManual = false } = {}){", 'native-ui.js explicit quota action');
    src = replaceOnce(src, 'refreshAccount(force, { allowAutoSwitch, forceSource, preferredAutoSwitchGroup })',
      'refreshAccount(force, { allowAutoSwitch, forceSource, preferredAutoSwitchGroup, explicitManual })', 'native-ui.js retain quota action on retry');
    src = replaceOnce(src, '      const isForce = Boolean(force && !onCooldown);',
      `      const allowForceRefresh = !globalThis.__agyLabManaged ||
        (options.labForceQuotaRefresh === true && forceSource === 'manual' && explicitManual === true);
      const isForce = Boolean(force && allowForceRefresh && !onCooldown);`, 'native-ui.js gate quota force and cooldown');
    src = replaceOnce(src, 'return adapter.retrieveUserQuotaSummary(isForce ? { forceRefresh: true } : {});',
      'return adapter.retrieveUserQuotaSummary(isForce ? { forceRefresh: true, ...(globalThis.__agyLabManaged && { __labManualForce: true }) } : {});',
      'native-ui.js pass explicit quota action to adapter');
    for (const [before, after] of [
      ['syncRes = await refreshAccount(true);', 'syncRes = await refreshAccount(true, { explicitManual: true });'],
      ['void Promise.resolve(refreshAccount(true))', 'void Promise.resolve(refreshAccount(true, { explicitManual: true }))'],
      ['const shouldForceQuota = Boolean(isForce);', 'const shouldForceQuota = Boolean(isForce && (!globalThis.__agyLabManaged || manualQuota === true));'],
      ['void refreshAccount(shouldForceQuota).catch', 'void refreshAccount(shouldForceQuota, { explicitManual: manualQuota === true }).catch'],
    ]) src = replaceOnce(src, before, after, 'native-ui.js label manual quota actions');
    src = replaceOnce(
      src,
      '    function loadProxyStatus() {',
      '    function loadProxyStatus() {\n      if (globalThis.__agyLabManaged) return Promise.resolve(null);',
      'native-ui.js loadProxyStatus',
    );
    src = replaceOnce(
      src,
      '    function refreshMacDirectLauncher() {',
      '    function refreshMacDirectLauncher() {\n      if (globalThis.__agyLabManaged) return Promise.resolve(null);',
      'native-ui.js refreshMacDirectLauncher',
    );
    src = replaceOnce(
      src,
      '    function refreshWindowsDirectLauncher() {',
      '    function refreshWindowsDirectLauncher() {\n      if (globalThis.__agyLabManaged) return Promise.resolve(null);',
      'native-ui.js refreshWindowsDirectLauncher',
    );
    const metricsClass = src.includes('pt-popover-card agy-metrics-menu') ? ' agy-metrics-menu' : '';
    src = replaceOnce(
      src,
      `          h(JC, { className: '!w-72 max-h-[80vh] overflow-y-auto pt-popover-card${metricsClass}', 'data-testid': 'agy-subagent-popover', 'aria-label': uiText('子智能体统计', 'Subagent telemetry'), role: 'dialog' },
            h('div', { className: 'flex flex-col pb-0.5' },
              h('div', { className: 'px-2 pt-1.5 pb-1 text-compact font-medium text-muted-foreground truncate', 'data-pt-tip': stats.modelName || undefined }, \`\${uiText('子智能体统计', 'Subagent telemetry')}\${stats.shortModel ? \` (\${stats.shortModel})\` : ''}\`),
              h(SubagentStatsBody, { stats })))));`,
      `          h(JC, { className: \`\${globalThis.__agyLabManaged ? '!w-80' : '!w-72'} max-h-[80vh] overflow-y-auto pt-popover-card${metricsClass}\`, 'data-testid': 'agy-subagent-popover', 'aria-label': uiText('子智能体统计', 'Subagent telemetry'), role: 'dialog' },
            h('div', { className: 'flex flex-col pb-0.5' },
              globalThis.__agyLabManaged && h(R.Fragment, null, h(ContextDetails, { data: stats, isSubagent: true }), separator('sub-composer-stats-sep')),
              h('div', { className: 'px-2 pt-1.5 pb-1 text-compact font-medium text-muted-foreground truncate', 'data-pt-tip': stats.modelName || undefined }, \`\${uiText('子智能体统计', 'Subagent telemetry')}\${stats.shortModel ? \` (\${stats.shortModel})\` : ''}\`),
              h(SubagentStatsBody, { stats })))));`,
      'native-ui.js merge subagent composer popover',
    );
    src = replaceOnce(
      src,
      '    function ContextDetails({ data, isSubagent = false }) {',
      '    function ContextDetails({ data, isSubagent = false, extrasOnly = false }) {',
      'native-ui.js ContextDetails extrasOnly signature',
    );
    src = replaceOnce(
      src,
      `      return h(R.Fragment, null,
        h('div', { className: 'flex flex-col px-2 pt-1.5 pb-1', 'data-testid': 'agy-context-breakdown' },
          showSessionLimitControl && h('div', { className: 'agy-ctx-limit-box', 'data-testid': 'agy-session-context-limit-box' },`,
      `      const showStepCache = !cw.compactedPending && stepTotalIn > 0;
      return h(R.Fragment, null,
        (!extrasOnly || showStepCache || showSessionLimitControl) && h(R.Fragment, null,
          extrasOnly && separator('step-cache-separator'),
          h('div', { className: extrasOnly ? 'flex flex-col px-2 pt-1 pb-1.5' : 'flex flex-col px-2 pt-1.5 pb-1', 'data-testid': 'agy-context-breakdown' },
            showSessionLimitControl && h('div', { className: 'agy-ctx-limit-box', 'data-testid': 'agy-session-context-limit-box' },`,
      'native-ui.js ContextDetails extrasOnly open',
    );
    const contextHeading = "          h('div', { className: 'flex items-center justify-between gap-2 mb-1.5', 'data-pt-tip': sectionTip },";
    src = replaceOnce(src, contextHeading, `          !extrasOnly && h(R.Fragment, null,\n${contextHeading}`,
      'native-ui.js ContextDetails keep session switcher outside context breakdown');
    src = replaceOnce(
      src,
      `            })),
          !cw.compactedPending && stepTotalIn > 0 && h('div', { className: 'flex flex-col gap-0.5 mt-2 pt-2 border-t border-border', 'data-testid': 'agy-step-cache-breakdown' },`,
      `            }))),
          showStepCache && h('div', { className: extrasOnly ? 'flex flex-col gap-0.5' : 'flex flex-col gap-0.5 mt-2 pt-2 border-t border-border', 'data-testid': 'agy-step-cache-breakdown' },`,
      'native-ui.js ContextDetails extrasOnly step cache',
    );
    const stepNewClass = src.includes("'text-foreground font-medium text-right whitespace-nowrap', style: { minWidth: '3.4em' } }, stepNewPct")
      ? 'text-foreground font-medium text-right whitespace-nowrap' : 'text-foreground text-right whitespace-nowrap';
    src = replaceOnce(
      src,
      `              h('span', { className: '${stepNewClass}', style: { minWidth: '3.4em' } }, stepNewPct)))),
        showOrchestrator && h(R.Fragment, null,`,
      `              h('span', { className: '${stepNewClass}', style: { minWidth: '3.4em' } }, stepNewPct))))),
        showOrchestrator && h(R.Fragment, null,`,
      'native-ui.js ContextDetails extrasOnly close',
    );
    const statsHeadingClass = src.includes("'px-2 pt-1.5 pb-1 text-xs text-muted-foreground' }, t('会话统计')")
      ? 'text-xs' : 'text-compact font-medium';
    src = replaceOnce(
      src,
      `      return h('div', { className: 'flex flex-col pb-0.5', 'data-testid': 'agy-session-stats' },
        h('div', { className: 'px-2 pt-1.5 pb-1 ${statsHeadingClass} text-muted-foreground' }, t('会话统计')),`,
      `      const statsCw = liveData?.contextWindow || {};
      const labCompactBadge = globalThis.__agyLabManaged && (statsCw.compactedPending
        ? h('span', {
            'data-testid': 'agy-compact-pending-badge',
            style: { fontSize: 11, padding: '1px 6px', borderRadius: 9999, background: 'color-mix(in srgb, var(--primary) 14%, transparent)', color: 'var(--primary)' }
          }, uiText('刚完成压缩（估）', 'Compacted (est.)'))
        : statsCw.compactions > 0 && h('span', {
            style: { fontSize: 11, padding: '1px 6px', borderRadius: 9999, background: 'var(--secondary)', color: 'var(--muted-foreground)' }
          }, uiText(\`已压缩 \${statsCw.compactions} 次\`, \`Compacted \${statsCw.compactions}x\`)));
      return h('div', { className: 'flex flex-col pb-0.5', 'data-testid': 'agy-session-stats' },
        h('div', { className: 'px-2 pt-1.5 pb-1 flex items-center justify-between gap-2 ${statsHeadingClass} text-muted-foreground' },
          h('span', null, t('会话统计')),
          labCompactBadge),`,
      'native-ui.js SessionStatsDetails compaction badge',
    );
    src = replaceOnce(
      src,
      `      const showContext = Boolean(hasConversation && options.contextRing);
      const showSpeed = Boolean(hasConversation && options.speedStats);
      const resolvedQuotaItems = Array.isArray(quotaItems) && quotaItems.length ? quotaItems : (quotaInfo ? [quotaInfo] : []);
      const showQuota = Boolean(options.composerQuota && resolvedQuotaItems.length);`,
      `      const showContext = Boolean(!globalThis.__agyLabManaged && hasConversation && options.contextRing);
      const showSpeed = Boolean(hasConversation && options.speedStats);
      const resolvedQuotaItems = Array.isArray(quotaItems) && quotaItems.length ? quotaItems : (quotaInfo ? [quotaInfo] : []);
      const showQuota = Boolean(!globalThis.__agyLabManaged && options.composerQuota && resolvedQuotaItems.length);`,
      'native-ui.js NativeEntry hide duplicate context & quota pills',
    );
    src = replaceOnce(
      src,
      "          h(JC, { className: '!w-72 max-h-[80vh] overflow-y-auto pt-popover-card" + metricsClass + "', 'data-testid': 'agy-stats-popup', 'aria-label': t('会话统计'), role: 'dialog' }, h(SessionStatsDetails, { data }))),",
      "          h(JC, { className: `${globalThis.__agyLabManaged ? '!w-80' : '!w-72'} max-h-[80vh] overflow-y-auto pt-popover-card" + metricsClass + "`, 'data-testid': 'agy-stats-popup', 'aria-label': t('会话统计'), role: 'dialog' }, h(SessionStatsDetails, { data }), globalThis.__agyLabManaged && h(ContextDetails, { data, extrasOnly: true }))),",
      'native-ui.js NativeEntry unified popover card',
    );
    return replaceOnce(
      src,
      '    function checkForUpdateNotice({ force = false } = {}) {',
      '    function checkForUpdateNotice({ force = false } = {}) {\n      if (globalThis.__agyLabManaged) return Promise.resolve(null);',
      'native-ui.js checkForUpdateNotice',
    );
  });
}

export async function bundlePowertools(projectDir, rendererFile, outputDir) {
  for (const rel of REQUIRED_SOURCE_FILES) {
    try {
      if (!(await stat(path.join(projectDir, rel))).isFile()) throw new Error('not a file');
    } catch {
      throw new Error(`Agy Powertools project is missing required file: ${rel}`);
    }
  }
  const rendererSource = await readFile(rendererFile, 'utf8');
  checkRendererCompatibility(rendererSource);

  const { declaredNativeNames } = await import(
    pathToFileURL(path.join(projectDir, 'lib', 'native-cache.mjs')).href
  );
  const names = declaredNativeNames(rendererSource);
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error('Renderer is not compatible with Agy Powertools: no declared native names found');
  }

  await copyRuntimeTree(projectDir, outputDir);
  const libDir = path.join(outputDir, 'lib');
  await adaptBackendModules(libDir);
  await adaptRiskyBackend(libDir, { patchFile, replaceOnce, labDisabledSettings: LAB_DISABLED_SETTINGS });
  await adaptExternalModelBackend(libDir, { patchFile, replaceOnce });
  await adaptPricingBackend(libDir, { patchFile, replaceOnce });
  await adaptFrontendModules(libDir);
  await adaptRiskyFrontend(libDir, { patchFile, replaceOnce });
  await adaptExternalModelFrontend(libDir, { patchFile, replaceOnce });
  await adaptPricingFrontend(libDir, { patchFile, replaceOnce });
  await adaptSpeedCore(libDir, { patchFile, replaceOnce });
  await adaptExternalProgress(libDir, { patchFile, replaceOnce });
  await adaptChatgptQuota(libDir, { patchFile, replaceOnce });
  await adaptOverviewSources(libDir, { patchFile, replaceOnce });
  await adaptLabIntegration(libDir, { patchFile, replaceOnce });

  const pkg = JSON.parse(await readFile(path.join(outputDir, 'package.json'), 'utf8'));
  const sourceHash = createHash('sha256').update(rendererSource).digest('hex');
  await writeFile(
    path.join(outputDir, 'declared-names.json'),
    JSON.stringify({ format: 1, powertoolsVersion: pkg.version || '', sourceHash, names }),
    'utf8',
  );
  return { version: pkg.version || '', declaredCount: names.length };
}

function sameScriptPath(a, b) {
  const canonical = target => {
    let resolved;
    try { resolved = realpathSync(target); } catch { resolved = path.resolve(target); }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return canonical(a) === canonical(b);
}

const invokedDirectly = Boolean(process.argv[1]) && sameScriptPath(process.argv[1], fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const [projectDir, rendererFile, outputDir] = process.argv.slice(2);
  if (!projectDir || !rendererFile || !outputDir) {
    throw new Error('Usage: powertools_bundle.mjs <powertools-project> <renderer-main.js> <output-dir>');
  }
  await bundlePowertools(projectDir, rendererFile, outputDir);
}
