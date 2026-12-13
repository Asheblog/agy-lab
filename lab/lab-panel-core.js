'use strict';

// Shared DOM, formatting, and IPC helpers for AGY Lab's native-styled UI modules.
(() => {
  const ui = globalThis.__agyLabUi || (globalThis.__agyLabUi = {});

  function createLabApi() {
    const bridge = globalThis.__agyLabBridge;
    if (bridge && typeof bridge.invoke === 'function') {
      const call = (cmd, ...args) => bridge.invoke(cmd, ...args);
      return {
        googleAccounts: () => call('google-accounts'),
        onGoogleRenewalChange: fn => bridge.on('google-renewal-changed', fn),
        googleSwitch: email => call('google-switch', email),
        googleAdd: () => call('google-add'),
        googleBackupPreview: text => call('google-backup-preview', text),
        googleBackupImport: (text, indexes) => call('google-backup-import', text, indexes),
        googleRemove: email => call('google-remove', email),
        storageWarning: () => call('storage-warning'),
        siwcAccounts: () => call('siwc-accounts'),
        siwcAdd: () => call('siwc-add'),
        siwcSignIn: (id, reconsent) => call('siwc-signin', id, reconsent),
        siwcActivate: id => call('siwc-activate', id),
        siwcRemove: id => call('siwc-remove', id),
        siwcCancelSignIn: () => call('siwc-cancel-signin'),
        siwcQuota: force => call('siwc-quota', force),
        siwcQuotaAuthorize: id => call('siwc-quota-authorize', id),
        siwcQuotaDisconnect: id => call('siwc-quota-disconnect', id),
        siwcSetCodexBridge: enabled => call('siwc-set-codex-bridge', enabled),
        siwcOpenUsage: () => call('siwc-open-usage'),
        onSiwcQuotaChange: fn => bridge.on('siwc-quota-changed', fn),
        list: () => call('list'),
        discover: input => call('discover', input),
        saveDiscovered: input => call('save-discovered', input),
        test: (id, mode) => call('test', id, mode),
        remove: id => call('remove', id),
        setContext: (id, tokens) => call('set-context', id, tokens),
        setOrchestratorContext: (id, tokens) => call('set-orchestrator-context', id, tokens),
        setEfforts: (id, efforts) => call('set-efforts', id, efforts),
        setWireApi: (id, value) => call('set-wire-api', id, value),
        setOrchestratorOnly: (id, enabled) => call('set-orchestrator-only', id, enabled),
        setImageSupport: (id, enabled) => call('set-image-support', id, enabled),
        setSubscriptionSpeed: (id, speed, enabled) => call('set-subscription-speed', id, speed, enabled),
        historyMode: () => call('history-mode'),
        setHistoryMode: mode => call('set-history-mode', mode),
        proxyState: () => call('proxy-state'),
        setProxy: input => call('set-proxy', input),
        refreshProxy: () => call('refresh-proxy'),
        mcpSyncMode: () => call('mcp-sync-mode'),
        setMcpSyncMode: mode => call('set-mcp-sync-mode', mode),
        mcpImportPreview: text => call('mcp-import-preview', text),
        mcpImportApply: (text, previewId, names) => call('mcp-import-apply', text, previewId, names),
        openLabConfigDir: () => call('open-lab-config-dir'),
        showCloudInventory: () => call('show-cloud-inventory'),
        exportErrors: () => call('export-errors'),
        checkForUpdates: () => call('check-for-updates'),
        onOpenPanel: fn => bridge.on('open-panel', fn),
      };
    }
    return globalThis.modelConnections || null;
  }

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props && typeof props === 'object') {
      for (const [key, value] of Object.entries(props)) {
        if (value == null || value === false) continue;
        if (key === 'className') node.className = value;
        else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
        else if (key === 'dataset' && typeof value === 'object') Object.assign(node.dataset, value);
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
        else if (key === 'checked' || key === 'disabled' || key === 'hidden' || key === 'open' || key === 'required' || key === 'indeterminate') node[key] = Boolean(value);
        else if (key === 'value' || key === 'type' || key === 'placeholder' || key === 'title' || key === 'id' || key === 'htmlFor' || key === 'min' || key === 'max' || key === 'step' || key === 'rows' || key === 'accept' || key === 'autocomplete' || key === 'spellcheck') node[key] = value;
        else node.setAttribute(key, String(value));
      }
    }
    const appendChild = item => {
      if (item == null || item === false || item === true) return;
      if (Array.isArray(item)) { item.forEach(appendChild); return; }
      node.append(typeof item === 'string' || typeof item === 'number' ? document.createTextNode(String(item)) : item);
    };
    children.forEach(appendChild);
    return node;
  }

  function svgIcon(paths, size = 15) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function btn(label, onClick, variant = '', extra = {}) {
    return el('button', {
      type: 'button',
      className: variant ? `agy-lab-btn ${variant}` : 'agy-lab-btn',
      onClick,
      ...extra,
    }, label);
  }

  function cleanError(error) {
    const msg = error?.message || String(error || '操作失败');
    return msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }

  function formatCompact(value) {
    const n = Number(value) || 0;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
    return String(Math.round(n));
  }

  function formatResetDate(ms, lang = 'zh-CN') {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    try {
      return new Date(ms).toLocaleString(lang || 'zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    } catch {
      return '';
    }
  }

  function makeText(lang) {
    const isEn = typeof lang === 'string' && lang.toLowerCase().startsWith('en');
    return (zh, en) => (isEn ? (en ?? zh) : zh);
  }

  // Push notifications and invoke replies can reach the renderer in either order.
  // Selection indexes are valid only for the most recently displayed input.
  function createGoogleImportPreview(api, renderRows) {
    let revision = 0;
    let current;
    let selection;
    let timer;
    function clearPreview() {
      clearTimeout(timer);
      revision++;
      current = undefined;
      renderRows([]);
    }
    function invalidate() {
      selection = undefined;
      clearPreview();
    }
    function select(index, checked) {
      const id = current?.rows[index]?.selectionId;
      if (!id) return;
      // Until the first explicit choice, valid records are included by default.
      selection ??= new Set(current.rows.filter(row => !row.error).map(row => row.selectionId));
      if (checked) selection.add(id);
      else selection.delete(id);
    }
    async function preview(text) {
      clearTimeout(timer);
      if (!text.trim()) return clearPreview();
      const version = ++revision;
      let rows;
      try { rows = await api.googleBackupPreview(text); }
      catch (error) { rows = [{ error: cleanError(error) }]; }
      if (version !== revision) return;
      current = { text, rows };
      renderRows(rows, row => !row.error && (!selection || selection.has(row.selectionId)));
      return rows;
    }
    return {
      invalidate,
      select,
      preview,
      schedule(text) {
        clearPreview();
        if (text.trim()) timer = setTimeout(() => void preview(text), 250);
      },
      async forSubmit(text) {
        if (current?.text === text) return current.rows;
        const rows = await preview(text);
        // A fresh multi-account list must be seen before any verification starts.
        return rows?.length === 1 && !selection ? rows : null;
      },
    };
  }

  function createQuotaSnapshotState(onExpire) {
    let latest = null;
    let revision;
    let timer;
    const deadline = window => window?.expiresAt ?? (window?.resetsAt ? window.resetsAt * 1000 : Infinity);
    const deadlines = account => [deadline(account.fiveHour), deadline(account.weekly)];
    function scheduleExpiry() {
      clearTimeout(timer);
      const now = Date.now();
      const next = Math.min(...(latest?.accounts ?? []).flatMap(deadlines).filter(at => at > now));
      if (Number.isFinite(next)) {
        timer = setTimeout(() => {
          scheduleExpiry();
          onExpire();
        }, Math.min(next - now, 2 ** 31 - 1));
      }
    }
    return {
      accept(snapshot) {
        if (!Array.isArray(snapshot?.accounts)) return false;
        if (Number.isFinite(revision) && !(snapshot.revision > revision)) return false;
        revision = snapshot.revision;
        latest = snapshot;
        scheduleExpiry();
        return true;
      },
      read() {
        if (!latest) return null;
        const now = Date.now();
        const accounts = latest.accounts.map(account => {
          const current = window => Number.isFinite(window?.remainingFraction) && deadline(window) > now;
          const fiveHour = current(account.fiveHour) ? account.fiveHour : null;
          const weekly = current(account.weekly) ? account.weekly : null;
          return { ...account, fiveHour, weekly, source: fiveHour || weekly ? account.source : 'local-only' };
        });
        return { ...latest, accounts };
      },
      clear() {
        latest = null;
        clearTimeout(timer);
      },
    };
  }

  Object.assign(ui, {
    createLabApi,
    createGoogleImportPreview,
    createQuotaSnapshotState,
    el,
    svgIcon,
    btn,
    cleanError,
    formatCompact,
    formatResetDate,
    makeText,
  });
})();
