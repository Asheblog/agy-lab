'use strict';

// Shared AGY Lab environment (Proxy, History sync, Global MCP sync & import) and diagnostics/update UI module.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText } = ui;

  function mountEnvPanel(container, { api = ui.createLabApi(), lang = 'zh-CN', showTools = true } = {}) {
    if (!api) return { destroy() {}, refresh() {} };
    const txt = makeText(lang);
    let destroyed = false;
    let busy = false;
    let savedProxy;
    let mcpSyncState;
    let mcpRevision = 0;
    let mcpPreview;

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack', dataset: { testid: 'agy-lab-env-panel' } });
    const weakAlert = el('div', { className: 'agy-lab-alert', role: 'alert', hidden: true });

    // 1. Proxy card
    const proxyMode = el('select', { className: 'agy-lab-select', disabled: true });
    for (const [val, lbl] of [['system', txt('跟随系统代理', 'System proxy')], ['custom', txt('自定义代理', 'Custom proxy')], ['direct', txt('直连', 'Direct')]]) {
      proxyMode.append(new Option(lbl, val));
    }
    const proxyUrl = el('input', { className: 'agy-lab-input', type: 'url', placeholder: 'http://127.0.0.1:7890', autocomplete: 'off', spellcheck: false });
    const proxyUrlRow = el('div', { className: 'agy-lab-row agy-lab-field', hidden: true }, el('span', null, txt('代理地址', 'Proxy URL')), proxyUrl);
    const proxySummary = el('span', { className: 'agy-lab-grow agy-lab-muted', role: 'status' }, txt('正在读取代理设置…', 'Loading proxy settings…'));
    const proxyApply = btn(txt('应用', 'Apply'), () => void handleProxyApply(), 'primary', { disabled: true });
    const proxyCard = el('section', { className: 'agy-lab-card' },
      el('div', { className: 'agy-lab-card-head' }, el('h2', { className: 'agy-lab-card-title' }, txt('网络代理', 'Network Proxy'))),
      el('div', { className: 'agy-lab-row agy-lab-field' }, el('span', null, txt('连接方式', 'Mode')), proxyMode),
      proxyUrlRow,
      el('div', { className: 'agy-lab-row' }, proxySummary, proxyApply));

    // 2. History sync card
    const historyMode = el('select', { className: 'agy-lab-select' });
    historyMode.append(
      new Option(txt('独立', 'Separate'), 'separate'),
      new Option(txt('仅项目', 'Projects only'), 'projects-only'),
      new Option(txt('同步', 'Shared'), 'shared'));
    const historyNoteEl = el('div', { className: 'agy-lab-row agy-lab-muted', style: { minHeight: '0', paddingTop: '0' }, hidden: true });
    const historyCard = el('section', { className: 'agy-lab-card' },
      el('div', { className: 'agy-lab-card-head' }, el('h2', { className: 'agy-lab-card-title' }, txt('对话记录与项目', 'Conversations & Projects'))),
      el('div', { className: 'agy-lab-row agy-lab-field' }, el('span', null, txt('与原版 Antigravity', 'With original Antigravity')), historyMode),
      historyNoteEl);

    // 3. MCP sync & manual import card
    const mcpMode = el('select', { className: 'agy-lab-select', disabled: true });
    mcpMode.append(new Option(txt('独立', 'Separate'), 'separate'), new Option(txt('同步', 'Shared'), 'shared'));
    const mcpDirBtn = btn(txt('打开本机配置目录', 'Open local config folder'), () => void runBusy(txt('正在打开…', 'Opening…'), async () => {
      await api.openLabConfigDir();
      mcpStatus.textContent = '';
    }, mcpStatus));
    const mcpImportOpenBtn = btn(txt('导入 MCP 配置…', 'Import MCP JSON…'), () => showMcpImport(mcpDrawer.hidden), '', { disabled: true });
    const mcpSyncNoteEl = el('div', { className: 'agy-lab-sub', style: { padding: '0 16px 10px' }, hidden: true });
    const mcpStatus = el('div', { className: 'agy-lab-status', style: { padding: '0 16px 10px' }, role: 'status' });

    const mcpText = el('textarea', {
      className: 'agy-lab-textarea',
      rows: 4,
      spellcheck: false,
      autocomplete: 'off',
      placeholder: txt('粘贴已清除凭据的 MCP JSON，或选择文件', 'Paste credential-free MCP JSON or choose a file'),
    });
    const mcpFile = el('input', { type: 'file', accept: '.json,.jsonc,application/json', hidden: true });
    const mcpRows = el('div', { className: 'agy-lab-import-rows', role: 'group' });
    const mcpChooseBtn = btn(txt('选择文件…', 'Choose file…'), () => mcpFile.click());
    const mcpCloseBtn = btn(txt('关闭', 'Close'), () => showMcpImport(false), 'ghost');
    const mcpPreviewBtn = btn(txt('预览', 'Preview'), () => void previewMcpImport());
    const mcpApplyBtn = btn(txt('导入所选项', 'Import selected'), () => void handleMcpApply(), 'primary', { disabled: true });
    const mcpDrawer = el('div', { className: 'agy-lab-drawer', hidden: true },
      el('div', { className: 'agy-lab-muted' }, txt('不含凭据的 MCP 配置', 'Credential-free MCP config')),
      mcpText, mcpFile, mcpRows,
      el('div', { className: 'agy-lab-toolbar', style: { justifyContent: 'flex-end' } }, mcpChooseBtn, mcpCloseBtn, mcpPreviewBtn, mcpApplyBtn));

    const mcpCard = el('section', { className: 'agy-lab-card' },
      el('div', { className: 'agy-lab-card-head' },
        el('h2', { className: 'agy-lab-card-title' }, txt('MCP 与插件', 'MCP & Plugins')),
        el('div', { className: 'agy-lab-toolbar' }, mcpDirBtn, mcpImportOpenBtn)),
      el('div', { className: 'agy-lab-row agy-lab-field' }, el('span', null, txt('全局 MCP 与原版 Antigravity', 'Global MCP with original Antigravity')), mcpMode),
      mcpSyncNoteEl,
      mcpStatus,
      mcpDrawer);

    // 4. Diagnostics & updates card
    const toolsStatus = el('div', { className: 'agy-lab-status', role: 'status' });
    const toolsCard = showTools ? el('section', { className: 'agy-lab-card', dataset: { testid: 'agy-lab-tools-card' } },
      el('div', { className: 'agy-lab-card-head' }, el('h2', { className: 'agy-lab-card-title' }, txt('诊断与更新', 'Diagnostics & Updates'))),
      el('div', { className: 'agy-lab-row agy-lab-row-between' },
        el('span', null, txt('云端请求清单', 'Cloud request inventory')),
        btn(txt('显示文件', 'Reveal file'), () => void api.showCloudInventory?.().catch(e => { toolsStatus.textContent = cleanError(e); }))),
      el('div', { className: 'agy-lab-row agy-lab-row-between' },
        el('span', null, txt('会话错误信息', 'Conversation error logs')),
        btn(txt('导出错误信息…', 'Export errors…'), () => void api.exportErrors?.().catch(e => { toolsStatus.textContent = cleanError(e); }))),
      el('div', { className: 'agy-lab-row agy-lab-row-between' },
        el('span', null, txt('Antigravity Lab 更新', 'Antigravity Lab updates')),
        btn(txt('检查更新…', 'Check for updates…'), () => void api.checkForUpdates?.().catch(e => { toolsStatus.textContent = cleanError(e); })))) : null;

    root.append(...[weakAlert, proxyCard, historyCard, mcpCard, toolsCard, toolsStatus].filter(Boolean));
    container.replaceChildren(root);

    const mcpImportDisabled = () => !mcpSyncState || mcpSyncState.mode === 'shared' || mcpSyncState.active === 'shared';
    const mcpSelection = () => [...mcpRows.querySelectorAll('input:checked:not(:disabled)')].map(b => b.value);
    const matchingMcpPreview = () => (mcpPreview?.text === mcpText.value ? mcpPreview : undefined);

    function syncDisabled() {
      proxyCard.inert = busy;
      historyCard.inert = busy;
      mcpCard.inert = busy;
      renderProxyControls();
      mcpApplyBtn.disabled = busy || !matchingMcpPreview() || !mcpSelection().length;
    }

    async function runBusy(message, fn, target = toolsStatus) {
      if (busy || destroyed) return;
      busy = true;
      syncDisabled();
      target.textContent = message;
      try { await fn(); }
      catch (error) { target.textContent = cleanError(error); }
      finally {
        busy = false;
        if (!destroyed) syncDisabled();
      }
    }

    function renderProxyControls() {
      const custom = proxyMode.value === 'custom';
      proxyUrlRow.hidden = !custom;
      proxyApply.textContent = savedProxy?.mode === 'system' && proxyMode.value === 'system'
        ? txt('重新探测', 'Redetect') : txt('应用并重启服务', 'Apply & restart');
      proxyApply.disabled = busy || !savedProxy || (custom && !proxyUrl.value.trim());
    }

    function renderProxyState(state) {
      if (destroyed || !state) return;
      savedProxy = state;
      proxyMode.value = state.mode;
      proxyMode.disabled = false;
      proxyUrl.value = state.url || '';
      proxySummary.textContent = state.activeSummary || '';
      renderProxyControls();
    }

    async function handleProxyApply() {
      const mode = proxyMode.value;
      const refresh = mode === 'system' && savedProxy?.mode === mode;
      await runBusy(refresh ? txt('正在探测系统代理…', 'Detecting system proxy…') : txt('正在应用代理设置…', 'Applying proxy settings…'), async () => {
        const state = refresh ? await api.refreshProxy() : await api.setProxy({ mode, url: proxyUrl.value });
        renderProxyState(state);
      }, proxySummary);
    }

    function renderHistoryState({ mode, active }) {
      if (destroyed) return;
      historyMode.value = mode;
      let note = '';
      if (mode !== active) {
        note = mode === 'shared'
          ? txt('重启后同步对话和项目，包括项目权限和启动脚本。', 'After restart, conversations and projects will sync with original Antigravity.')
          : mode === 'projects-only'
            ? txt('重启后只共享项目（包括权限和启动脚本），对话保持独立。', 'After restart, only projects (including permissions and setup scripts) will sync; conversations stay separate.')
            : txt('重启后恢复 Lab 自己的对话和项目。', 'After restart, Lab will use its own separate conversations and projects.');
      } else if (mode === 'shared') {
        note = txt('与原版共用对话和项目，请勿同时运行两个应用。', 'Shared with original Antigravity. Avoid running both apps simultaneously.');
      } else if (mode === 'projects-only') {
        note = txt('与原版共用项目，对话保持独立。请勿同时运行两个应用。', 'Projects are shared with original Antigravity while conversations stay separate. Avoid running both apps simultaneously.');
      }
      historyNoteEl.textContent = note;
      historyNoteEl.hidden = !note;
    }

    function invalidateMcpPreview() {
      mcpRevision += 1;
      mcpPreview = undefined;
      mcpRows.replaceChildren();
      mcpApplyBtn.disabled = true;
    }

    function showMcpImport(open) {
      if (open && mcpImportDisabled()) return;
      mcpDrawer.hidden = !open;
      mcpImportOpenBtn.setAttribute('aria-expanded', String(open));
      if (open) mcpText.focus();
      else { mcpText.value = ''; invalidateMcpPreview(); }
    }

    function renderMcpSyncState(state) {
      if (destroyed || !state) return;
      mcpSyncState = state;
      mcpMode.value = state.mode;
      mcpMode.disabled = false;
      let note = '';
      if (state.mode !== state.active) {
        note = state.mode === 'shared'
          ? txt('重启后每次启动将单向同步原版全局 MCP 配置（不修改原版）。', 'After restart, global MCP will sync one-way from original Antigravity.')
          : txt('重启后停止同步并恢复 Lab 原有的全局 MCP 配置。', 'After restart, global MCP will return to Lab-local config.');
      } else if (state.mode === 'shared') {
        if (state.sourceStatus === 'error') {
          note = txt('未能在当前 WSL 发行版同步全局 MCP 配置，当前保留发行版原有配置。', 'Could not sync global MCP config in this WSL distro; keeping the distro copy.');
        } else {
          note = state.sourceStatus === 'missing'
            ? txt('未找到原版全局 MCP 配置，当前使用空配置。', 'Original global MCP config not found; using empty config.')
            : txt(`已从原版同步 ${state.serverCount} 个全局 MCP 服务。`, `Synced ${state.serverCount} global MCP server(s) from original.`);
        }
      }
      mcpSyncNoteEl.textContent = note;
      mcpSyncNoteEl.hidden = !note;
      mcpImportOpenBtn.disabled = mcpImportDisabled();
      if (mcpImportDisabled() && !mcpDrawer.hidden) showMcpImport(false);
    }

    async function previewMcpImport(file) {
      invalidateMcpPreview();
      const rev = mcpRevision;
      await runBusy(txt('正在读取配置…', 'Inspecting config…'), async () => {
        if (file) {
          if (file.size > 1024 * 1024) throw new Error(txt('MCP 配置不能超过 1 MB。', 'MCP config must be under 1 MB.'));
          const contents = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
          if (destroyed || rev !== mcpRevision) return;
          mcpText.value = contents;
        }
        const text = mcpText.value;
        const { servers, contentId } = await api.mcpImportPreview(text);
        if (destroyed || rev !== mcpRevision || text !== mcpText.value) return;
        mcpPreview = { text, contentId };
        mcpRows.replaceChildren(...servers.map(s => {
          const disabled = Boolean(s.blockedReason || s.existsInLab);
          const box = el('input', { type: 'checkbox', value: s.name || '', checked: !disabled && s.defaultSelected, disabled });
          return el('label', { className: 'agy-lab-check agy-lab-import-row' },
            box,
            el('span', { className: 'agy-lab-grow', style: { fontWeight: '500' } }, s.name || txt('无法导入的服务', 'Unsupported server')),
            el('span', { className: 'agy-lab-import-state' }, s.blockedReason || (s.existsInLab ? txt('已有', 'Exists') : s.transport)));
        }));
        mcpApplyBtn.disabled = !mcpSelection().length;
        mcpStatus.textContent = txt('只导入你信任的 MCP 服务。', 'Only import MCP servers you trust.');
      }, mcpStatus);
    }

    async function handleMcpApply() {
      const preview = matchingMcpPreview();
      const names = mcpSelection();
      if (!preview || !names.length) return;
      await runBusy(txt('正在导入…', 'Importing…'), async () => {
        const { imported } = await api.mcpImportApply(preview.text, preview.contentId, names);
        showMcpImport(false);
        mcpStatus.textContent = txt(`已向 Lab 本机配置导入 ${imported.length} 个 MCP 服务，重启 Lab 后生效。`, `Imported ${imported.length} MCP server(s) into the local desktop config; restart Lab to apply.`);
      }, mcpStatus);
    }

    proxyMode.addEventListener('change', renderProxyControls);
    proxyUrl.addEventListener('input', renderProxyControls);
    historyMode.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
      await api.setHistoryMode(historyMode.value);
      renderHistoryState(await api.historyMode());
    }));
    mcpMode.addEventListener('change', () => {
      const next = mcpMode.value;
      if (mcpSyncState) mcpMode.value = mcpSyncState.mode;
      void runBusy(txt('正在保存…', 'Saving…'), async () => {
        renderMcpSyncState(await api.setMcpSyncMode(next));
        mcpStatus.textContent = '';
      }, mcpStatus);
    });
    mcpText.addEventListener('input', () => { invalidateMcpPreview(); mcpStatus.textContent = ''; });
    mcpRows.addEventListener('change', () => { mcpApplyBtn.disabled = busy || !matchingMcpPreview() || !mcpSelection().length; });
    mcpFile.addEventListener('change', () => {
      const [file] = mcpFile.files || [];
      mcpFile.value = '';
      if (file) void previewMcpImport(file);
    });

    async function refresh() {
      if (destroyed) return;
      await Promise.all([
        api.proxyState().then(renderProxyState, e => { if (!destroyed) proxySummary.textContent = cleanError(e); }),
        api.historyMode().then(renderHistoryState, () => {}),
        api.mcpSyncMode().then(renderMcpSyncState, e => { if (!destroyed) mcpStatus.textContent = cleanError(e); }),
        api.storageWarning?.().then(warning => {
          if (destroyed) return;
          weakAlert.textContent = warning === 'legacy'
            ? txt('Lab 已检测到系统密钥环，但以前保存的部分凭据仍使用较弱保护。', 'System keyring detected, but earlier credentials still use weaker storage.')
            : txt('当前未使用系统密钥环保护 Lab 的凭据，本地保护较弱。', 'System keyring unavailable; saved credentials use weaker local storage.');
          weakAlert.hidden = !warning;
        }, () => {}),
      ]);
    }

    void refresh();
    return {
      refresh,
      destroy() { destroyed = true; },
    };
  }

  Object.assign(ui, { mountEnvPanel });
})();
