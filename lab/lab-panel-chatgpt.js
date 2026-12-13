'use strict';

// Shared ChatGPT subscription accounts, quota cards, and combined accounts panel UI module.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, svgIcon, btn, cleanError, formatCompact, formatResetDate, makeText } = ui;

  const BRIDGE_NOTES = {
    not_found: ['未检测到本机 Codex', 'Local Codex not found'],
    unauthenticated: ['本机 Codex 未登录', 'Local Codex not signed in'],
    no_limits: ['本机 Codex 暂无额度数据', 'No quota data from local Codex'],
    store_blocked: ['微软商店版 Codex 受限', 'Microsoft Store Codex restricted'],
    proxy_conflict: ['分流代理不支持自动读取', 'Split proxy prevents reading Codex'],
    error: ['读取本机 Codex 失败', 'Failed to read local Codex'],
  };

  const REFRESH_ICON = ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'];
  const EXTERNAL_ICON = ['M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6', 'M15 3h6v6', 'M10 14L21 3'];

  function mountChatgptAccounts(container, { api = ui.createLabApi(), lang = 'zh-CN', includeModels = true, onFetchModels = null, onChanged = null } = {}) {
    if (!api) return { destroy() {}, refresh() {} };
    const txt = makeText(lang);
    let destroyed = false;
    let busy = false;
    let signingIn = false;
    let refreshingQuota = false;
    let accounts = [];
    let activeIdentity;
    const quotaState = ui.createQuotaSnapshotState(render);
    const acceptQuota = snapshot => !destroyed && quotaState.accept(snapshot);

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack', dataset: { testid: 'agy-lab-chatgpt-quota-section' } });
    const refreshBtn = btn(svgIcon(REFRESH_ICON, 14), () => void refreshQuota(true), 'ghost icon', {
      title: txt('刷新 ChatGPT 额度', 'Refresh ChatGPT quota'),
      'aria-label': txt('刷新 ChatGPT 额度', 'Refresh ChatGPT quota'),
      hidden: true,
    });
    const usageBtn = btn([el('span', null, txt('官网用量', 'Usage')), svgIcon(EXTERNAL_ICON, 12)], () => { void api.siwcOpenUsage?.(); }, 'ghost', {
      dataset: { testid: 'agy-lab-chatgpt-open-usage' },
      hidden: true,
    });
    const modelsBtn = btn(txt('获取订阅模型', 'Fetch models'), () => {
      if (onFetchModels) onFetchModels();
      else void siwcModels?.fetchSiwcModels({ scrollIntoView: true });
    }, '', { hidden: true });
    const cancelBtn = btn(txt('取消登录', 'Cancel'), () => { void api.siwcCancelSignIn().catch(e => { statusEl.textContent = cleanError(e); }); }, 'ghost', { hidden: true });
    const addBtn = btn('Sign in with ChatGPT', () => void runSignIn(() => api.siwcAdd()), 'primary');

    const titleEl = el('h2', { className: 'agy-lab-section-title' }, txt('ChatGPT 订阅', 'ChatGPT Subscription'));
    const sectionHead = el('div', { className: 'agy-lab-section-head' },
      titleEl,
      el('div', { className: 'agy-lab-toolbar' }, refreshBtn, usageBtn, modelsBtn, cancelBtn, addBtn));
    const bodyHost = el('div', null);
    const bridgeBox = el('input', { type: 'checkbox' });
    const bridgeNote = el('span', { className: 'agy-lab-muted' });
    const bridgeBar = el('div', { className: 'agy-lab-row agy-lab-row-between agy-lab-divider', style: { minHeight: '40px', padding: '8px 14px' }, hidden: true },
      el('label', { className: 'agy-lab-check' }, bridgeBox, el('span', null, txt('读取本机 Codex 剩余额度', 'Read local Codex remaining quota'))),
      bridgeNote);
    const card = el('div', { className: 'agy-lab-card' }, bodyHost, bridgeBar);
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });
    const modelsSlot = includeModels && !onFetchModels && ui.mountModelsPanel
      ? el('div', { style: { display: 'contents' } }) : null;
    root.append(sectionHead, card);
    if (modelsSlot) root.append(modelsSlot);
    root.append(statusEl);
    container.replaceChildren(root);
    const activeAccount = () => accounts.find(a => a.active);
    const siwcModels = modelsSlot ? ui.mountModelsPanel(modelsSlot, {
      api, lang, scope: 'siwc', getSiwcAccountId: () => activeAccount()?.id ?? null,
    }) : null;

    function setAccounts(next) {
      accounts = next;
      const active = activeAccount();
      const identity = JSON.stringify([active?.id ?? null, active?.sharing === true, active?.status ?? '']);
      if (activeIdentity !== undefined && identity !== activeIdentity) siwcModels?.invalidateSiwc?.();
      activeIdentity = identity;
    }

    function accountChanged() {
      void siwcModels?.refresh();
      onChanged?.();
    }

    const accountLabel = a => a.account?.email || a.account?.name || txt('ChatGPT 账号', 'ChatGPT Account');

    function syncControls() {
      const hasAccounts = accounts.length > 0;
      const sharingAccounts = accounts.filter(a => a.status === 'connected' && a.sharing);
      const hasSharing = sharingAccounts.length > 0;
      const quotaSnapshot = quotaState.read();
      const quotaById = new Map((quotaSnapshot?.accounts || []).map(a => [a.accountId, a]));
      const allOauthReady = hasSharing && sharingAccounts.every(a => quotaById.get(a.id)?.quotaAuthStatus === 'connected');
      refreshBtn.hidden = !hasSharing;
      refreshBtn.disabled = busy || refreshingQuota;
      usageBtn.hidden = !hasAccounts;
      usageBtn.disabled = busy;
      modelsBtn.hidden = !((onFetchModels || siwcModels) && activeAccount()?.sharing);
      modelsBtn.disabled = busy;
      cancelBtn.hidden = !signingIn;
      cancelBtn.disabled = false;
      addBtn.textContent = hasAccounts ? txt('添加账号', 'Add account') : 'Sign in with ChatGPT';
      addBtn.disabled = busy;
      const storageError = quotaSnapshot?.storageError;
      bridgeBar.hidden = !hasAccounts || (allOauthReady && !storageError);
      if (quotaSnapshot) {
        bridgeBox.checked = quotaSnapshot.bridgeEnabled !== false;
        const notePair = quotaSnapshot.bridgeEnabled ? BRIDGE_NOTES[quotaSnapshot.bridgeStatus] : null;
        bridgeNote.textContent = storageError
          ? txt(storageError, 'Cannot read quota settings. Local Codex access is paused.')
          : notePair ? txt(notePair[0], notePair[1]) : '';
      }
      bridgeBox.disabled = busy || refreshingQuota || !quotaSnapshot || Boolean(storageError);
      bodyHost.querySelectorAll('button').forEach(b => { b.disabled = busy; });
    }

    async function runBusy(message, fn) {
      if (busy || destroyed) return;
      busy = true;
      siwcModels?.setAccountLocked?.(true);
      syncControls();
      statusEl.textContent = message;
      try { await fn(); }
      catch (error) { statusEl.textContent = cleanError(error); }
      finally {
        busy = false;
        siwcModels?.setAccountLocked?.(false);
        if (!destroyed) syncControls();
      }
    }

    function runSignIn(operation) {
      return runBusy(txt('请在系统浏览器完成 ChatGPT 授权…', 'Complete ChatGPT sign-in in your browser…'), async () => {
        signingIn = true;
        syncControls();
        try {
          setAccounts(await operation());
          statusEl.textContent = txt('已完成 ChatGPT 登录。', 'ChatGPT sign-in complete.');
          render();
          await refreshQuota(false);
          accountChanged();
        } finally {
          signingIn = false;
          await refreshAccountsOnly();
        }
      });
    }

    function renderQuotaPill(label, win, source) {
      if (!Number.isFinite(win?.remainingFraction)) return null;
      const frac = win.remainingFraction;
      const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
      const tone = frac < 0.1 ? 'critical' : frac < 0.25 ? 'warning' : 'ok';
      const resetText = win.resetsAt ? formatResetDate(win.resetsAt * 1000, lang) : '';
      const remaining = txt(`${label} 剩余 ${pct}%`, `${label} ${pct}% remaining`);
      const tip = [remaining, source, resetText && txt(`${resetText} 重置`, `Resets ${resetText}`)].filter(Boolean).join(' · ');
      return el('span', { className: 'agy-lab-qpill', dataset: { tone }, title: tip },
        el('span', { className: 'agy-lab-muted', style: { fontSize: '10.5px' } }, label),
        el('span', null, `${pct}%`),
        el('span', { className: 'agy-lab-qpill-bar', style: { width: `${pct}%` } }));
    }

    function renderQuotaColumn(info, isReady) {
      if (!isReady || !info) return el('span', { className: 'agy-lab-muted' }, '-');
      const source = {
        'wham-oauth': txt('ChatGPT 实时额度', 'ChatGPT live quota'),
        'codex-bridge': txt('本机 Codex', 'Local Codex'),
        'siwc-header': txt('订阅响应头', 'Subscription response headers'),
        'local-only': txt('本机统计', 'Local usage'),
      }[info.source];
      const pills = [
        renderQuotaPill(txt('周', '7d'), info.weekly, source),
        renderQuotaPill('5h', info.fiveHour, source),
      ].filter(Boolean);
      // A provider limit error does not specify which window was exhausted.
      if (info.limitHitAt) {
        pills.push(el('span', { className: 'agy-lab-qpill', dataset: { tone: 'critical' }, title: source },
          txt('已达限额', 'Limit reached')));
      }
      if (!pills.length) return el('span', { className: 'agy-lab-muted', title: source }, '-');
      return el('span', { className: 'agy-lab-qpills', style: { flexDirection: 'column', alignItems: 'flex-start' } }, pills);
    }

    function renderUsageColumn(info, isReady) {
      if (!isReady) return el('span', { className: 'agy-lab-muted' }, '-');
      const w7 = info?.localUsage?.window7d;
      const w5 = info?.localUsage?.window5h;
      const req7 = w7?.requests || 0;
      const req5 = w5?.requests || 0;
      if (!req7 && !req5) return el('span', { className: 'agy-lab-muted' }, '-');
      const tok7 = (w7?.inputTokens || 0) + (w7?.outputTokens || 0);
      const tok5 = (w5?.inputTokens || 0) + (w5?.outputTokens || 0);
      return el('div', null,
        el('div', null, req7 > 0 ? `${formatCompact(tok7)} · ${req7} ${txt('次', 'req')}` : '-'),
        req5 > 0 && el('div', { className: 'agy-lab-sub' }, `5h ${formatCompact(tok5)} · ${req5} ${txt('次', 'req')}`));
    }

    function authorizeQuota(acct) {
      if (!api.siwcQuotaAuthorize) return;
      return runBusy(txt(`请在系统浏览器完成 ${accountLabel(acct)} 的额度查询授权…`, `Authorize quota access for ${accountLabel(acct)} in your browser…`), async () => {
        signingIn = true;
        syncControls();
        try {
          acceptQuota(await api.siwcQuotaAuthorize(acct.id));
          statusEl.textContent = txt(`已连接 ${accountLabel(acct)} 的实时额度查询。`, `Connected live quota for ${accountLabel(acct)}.`);
          render();
          onChanged?.();
        } finally {
          signingIn = false;
          syncControls();
        }
      });
    }

    function accountActionButtons(acct, info, isReady) {
      const items = [];
      if (isReady && api.siwcQuotaAuthorize) {
        const authStatus = info?.quotaAuthStatus || 'disconnected';
        if (authStatus === 'connected') {
          items.push(btn(txt('断开额度', 'Disconnect quota'), () => void runBusy(txt('正在断开额度授权…', 'Disconnecting quota…'), async () => {
            acceptQuota(await api.siwcQuotaDisconnect(acct.id));
            statusEl.textContent = txt(`已断开 ${accountLabel(acct)} 的额度授权。`, `Disconnected quota for ${accountLabel(acct)}.`);
            render();
            onChanged?.();
          }), 'ghost'));
        } else {
          items.push(btn(
            authStatus === 'reauth_required' ? txt('重连额度', 'Reconnect quota') : txt('授权查额度', 'Authorize quota'),
            () => void authorizeQuota(acct),
            authStatus === 'reauth_required' ? 'primary' : '',
          ));
        }
      }
      if (!acct.active) {
        items.push(btn(txt('切换', 'Switch'), () => void runBusy(txt('正在切换账号…', 'Switching account…'), async () => {
          setAccounts(await api.siwcActivate(acct.id));
          statusEl.textContent = txt(`已切换到 ${accountLabel(acct)}，后续请求使用该账号。`, `Switched to ${accountLabel(acct)}.`);
          render();
          await refreshQuota(false);
          accountChanged();
        }), 'ghost'));
      }
      if (acct.status !== 'unreadable') {
        items.push(btn(acct.status === 'connected' ? txt('重新授权', 'Reauthorize') : txt('重新登录', 'Sign in again'),
          () => void runSignIn(() => api.siwcSignIn(acct.id, acct.status === 'connected')), 'ghost'));
      }
      items.push(btn(txt('移除', 'Remove'), () => void runBusy(txt('正在移除 ChatGPT 账号…', 'Removing account…'), async () => {
        const res = await api.siwcRemove(acct.id);
        setAccounts(res.accounts || []);
        statusEl.textContent = res.warning || txt(`已移除 ${accountLabel(acct)}。`, `Removed ${accountLabel(acct)}.`);
        render();
        await refreshQuota(false);
        accountChanged();
      }), 'ghost danger'));
      return el('div', { className: 'agy-lab-toolbar', style: { justifyContent: 'flex-end' } }, items);
    }

    function render() {
      if (destroyed) return;
      titleEl.textContent = accounts.length
        ? txt(`ChatGPT 订阅 (${accounts.length})`, `ChatGPT Subscription (${accounts.length})`)
        : txt('ChatGPT 订阅', 'ChatGPT Subscription');
      if (!accounts.length) {
        bodyHost.replaceChildren(el('div', { className: 'agy-lab-empty' }, txt('还没有登录 ChatGPT 账号。', 'No ChatGPT account signed in yet.')));
        syncControls();
        return;
      }
      const quotaSnapshot = quotaState.read();
      const quotaById = new Map((quotaSnapshot?.accounts || []).map(a => [a.accountId, a]));
      const sorted = [...accounts].sort((a, b) => Number(b.active) - Number(a.active));
      const table = el('div', { className: 'agy-lab-table-wrap', dataset: { testid: 'agy-lab-chatgpt-accounts-quota' } },
        el('table', { className: 'agy-lab-table' },
          el('thead', null, el('tr', null,
            el('th', null, txt('账号', 'Account')),
            el('th', null, txt('额度', 'Quota')),
            el('th', { className: 'numeric' }, txt('近 7 天用量', 'Local 7d')),
            el('th', { className: 'numeric' }, txt('操作', 'Actions')))),
          el('tbody', null, ...sorted.map(acct => {
            const info = quotaById.get(acct.id);
            const isReady = acct.status === 'connected' && acct.sharing;
            let subText = null;
            if (!isReady) {
              const reason = acct.status === 'unreadable'
                ? txt('登录文件无法读取，请移除后重新添加', 'Credentials unreadable; remove and re-add')
                : acct.status !== 'connected' ? txt('登录已失效', 'Session expired') : txt('已登录，未授权订阅共享', 'Signed in without subscription sharing');
              subText = el('div', { className: 'agy-lab-sub' }, reason);
            } else if (info?.quotaAuthError) {
              subText = el('div', { className: 'agy-lab-error-text' }, info.quotaAuthError);
            } else if (info?.codexAccountMismatch) {
              subText = el('div', { className: 'agy-lab-sub' }, txt('本机 Codex 为其他账号', 'Local Codex: other account'));
            }
            return el('tr', { dataset: { testid: `agy-lab-chatgpt-row-${acct.id}` } },
              el('td', null,
                el('div', { className: 'agy-lab-name' },
                  el('span', null, accountLabel(acct)),
                  acct.active && el('span', { className: 'agy-lab-pill', dataset: { tone: 'active' } }, txt('当前', 'Active')),
                  info?.planLabel && el('span', { className: 'agy-lab-pill' }, info.planLabel)),
                subText),
              el('td', null, renderQuotaColumn(info, isReady)),
              el('td', { className: 'numeric' }, renderUsageColumn(info, isReady)),
              el('td', { className: 'numeric' }, accountActionButtons(acct, info, isReady)));
          }))));
      bodyHost.replaceChildren(table);
      syncControls();
    }

    async function refreshAccountsOnly() {
      if (destroyed) return;
      try {
        setAccounts(await api.siwcAccounts());
        render();
      } catch { /* keep previous state */ }
    }

    async function refreshQuota(force = false) {
      if (destroyed || refreshingQuota || !api.siwcQuota) return;
      refreshingQuota = true;
      syncControls();
      try { acceptQuota(await api.siwcQuota(force)); }
      catch (error) { if (force && !destroyed) statusEl.textContent = cleanError(error); }
      finally {
        refreshingQuota = false;
        if (!destroyed) render();
      }
    }

    bridgeBox.addEventListener('change', () => {
      if (!api.siwcSetCodexBridge) return;
      const enabled = Boolean(bridgeBox.checked);
      refreshingQuota = true;
      statusEl.textContent = '';
      syncControls();
      void api.siwcSetCodexBridge(enabled)
        .then(acceptQuota)
        .catch(error => { if (!destroyed) statusEl.textContent = cleanError(error); })
        .finally(() => { refreshingQuota = false; if (!destroyed) render(); });
    });

    const onFocus = () => { if (!busy && !destroyed) { void refreshAccountsOnly(); void refreshQuota(false); } };
    window.addEventListener('focus', onFocus);
    const offQuota = api.onSiwcQuotaChange?.(snapshot => {
      if (Array.isArray(snapshot?.accounts)) {
        if (acceptQuota(snapshot)) render();
        return;
      }
      void refreshQuota(false);
    });
    void Promise.all([refreshAccountsOnly(), refreshQuota(false)]);

    return {
      refresh(force = false) { return Promise.all([refreshAccountsOnly(), refreshQuota(force), siwcModels?.refresh()]); },
      destroy() {
        destroyed = true;
        siwcModels?.destroy();
        quotaState.clear();
        window.removeEventListener('focus', onFocus);
        if (typeof offQuota === 'function') offQuota();
      },
    };
  }

  function mountAccountsPanel(container, opts = {}) {
    const wrap = el('div', { className: 'agy-lab-ui agy-lab-stack' });
    const googleSlot = el('div', null);
    const chatgptSlot = el('div', null);
    wrap.append(googleSlot, chatgptSlot);
    container.replaceChildren(wrap);
    const g = ui.mountGoogleAccounts
      ? ui.mountGoogleAccounts(googleSlot, opts)
      : { refresh() {}, updateQuota() {}, destroy() {} };
    const c = mountChatgptAccounts(chatgptSlot, opts);
    return {
      refresh(force = false) { return Promise.all([g.refresh(), c.refresh(force)]); },
      updateQuota(overlay) { g.updateQuota(overlay); },
      destroy() { g.destroy(); c.destroy(); },
    };
  }

  Object.assign(ui, { mountChatgptAccounts, mountAccountsPanel });
})();
