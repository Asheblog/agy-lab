'use strict';

(() => {
  const quotaApi = window.modelConnections;
  const byId = id => document.getElementById(id);

  const quotaState = globalThis.__agyLabUi.createQuotaSnapshotState(decorateAccounts);
  let refreshing = false;

  const BRIDGE_NOTES = {
    not_found: '未检测到本机 Codex',
    unauthenticated: '本机 Codex 未登录',
    no_limits: '本机 Codex 暂无额度数据',
    store_blocked: '微软商店版 Codex 受限',
    proxy_conflict: '系统分流代理不支持自动读取',
    error: '读取本机 Codex 失败',
  };

  function formatCompact(tokens) {
    const n = Number(tokens) || 0;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
    return String(Math.round(n));
  }

  function formatReset(resetsAtSec) {
    if (!Number.isFinite(resetsAtSec) || resetsAtSec <= 0) return '';
    const diffMs = resetsAtSec * 1000 - Date.now();
    if (diffMs <= 0) return '<1m';
    const totalMins = Math.floor(diffMs / 60_000);
    const days = Math.floor(totalMins / 1440);
    const hours = Math.floor((totalMins % 1440) / 60);
    const mins = totalMins % 60;
    if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
    if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
    return mins > 0 ? `${mins}m` : '<1m';
  }

  function formatLocalTooltip(info) {
    const w5 = info.localUsage?.window5h || {};
    const w7 = info.localUsage?.window7d || {};
    const total5 = (w5.inputTokens || 0) + (w5.outputTokens || 0);
    const total7 = (w7.inputTokens || 0) + (w7.outputTokens || 0);
    const parts = [];
    if (info.source === 'wham-oauth') parts.push('来源：ChatGPT 实时额度');
    else if (info.source === 'codex-bridge') parts.push('来源：本机 Codex（邮箱匹配）');
    else if (info.source === 'siwc-header') parts.push('来源：SIWC 响应头');
    else parts.push('来源：本机统计');
    if (w5.requests > 0) parts.push(`本机近 5h：${formatCompact(total5)} tok（${w5.requests} 次）`);
    if (w7.requests > 0) parts.push(`本机近 7d：${formatCompact(total7)} tok（${w7.requests} 次）`);
    if (info.limitHitAt) parts.push(`最近触顶：${new Date(info.limitHitAt).toLocaleTimeString()}`);
    return parts.join('\n');
  }

  function makeWindowPill(label, win, tooltip) {
    const pct = Math.round(win.remainingFraction * 100);
    const tone = pct < 10 ? 'critical' : pct < 25 ? 'warning' : 'ok';
    const reset = formatReset(win.resetsAt);
    const pill = document.createElement('span');
    pill.className = 'quota-pill';
    pill.dataset.tone = tone;
    pill.title = reset ? `${label} 剩余 ${pct}% · ${reset} 后重置\n${tooltip}` : `${label} 剩余 ${pct}%\n${tooltip}`;
    const lbl = document.createElement('span');
    lbl.className = 'quota-pill-lbl';
    lbl.textContent = label;
    const val = document.createElement('span');
    val.textContent = `${pct}%`;
    pill.append(lbl, val);
    if (reset) {
      const resetEl = document.createElement('span');
      resetEl.className = 'quota-pill-reset';
      resetEl.textContent = reset;
      pill.append(resetEl);
    }
    const bar = document.createElement('span');
    bar.className = 'quota-pill-bar';
    bar.style.width = `${pct}%`;
    pill.append(bar);
    return pill;
  }

  function renderQuotaRow(info) {
    const row = document.createElement('div');
    row.className = 'quota-row';
    const tooltip = formatLocalTooltip(info);

    if (info.limitHitAt) {
      const hit = document.createElement('span');
      hit.className = 'quota-limit';
      hit.textContent = '已触达限额';
      hit.title = tooltip;
      row.append(hit);
    }
    if (info.fiveHour) row.append(makeWindowPill('5h', info.fiveHour, tooltip));
    if (info.weekly) row.append(makeWindowPill('周', info.weekly, tooltip));

    if (!info.fiveHour && !info.weekly) {
      const w5 = info.localUsage?.window5h || {};
      const w7 = info.localUsage?.window7d || {};
      const total5 = (w5.inputTokens || 0) + (w5.outputTokens || 0);
      const total7 = (w7.inputTokens || 0) + (w7.outputTokens || 0);
      const local = document.createElement('span');
      local.className = 'quota-local';
      local.title = tooltip;
      if (w5.requests > 0 || w7.requests > 0) {
        const segs = [];
        if (w5.requests > 0) segs.push(`本机 5h ${formatCompact(total5)} (${w5.requests}次)`);
        if (w7.requests > 0) segs.push(`7d ${formatCompact(total7)}`);
        local.textContent = segs.join(' · ');
      } else {
        local.textContent = '本机暂无调用';
      }
      row.append(local);
      if (info.codexAccountMismatch) {
        const note = document.createElement('span');
        note.className = 'quota-local';
        note.textContent = '· 本机 Codex 为其他账号';
        row.append(note);
      }
    }
    return row;
  }

  function isBusy() {
    return (typeof busy === 'boolean' && busy) || refreshing;
  }

  function updateToolbar(hasAccounts, latestSnapshot) {
    const refreshBtn = byId('siwcQuotaRefresh');
    const usageBtn = byId('siwcUsageLink');
    const bar = byId('siwcQuotaBar');
    const box = byId('siwcCodexBridge');
    const note = byId('siwcBridgeNote');
    if (refreshBtn) {
      refreshBtn.hidden = !hasAccounts;
      refreshBtn.disabled = isBusy();
      refreshBtn.textContent = refreshing ? '刷新中…' : '刷新额度';
    }
    if (usageBtn) {
      usageBtn.hidden = !hasAccounts;
      usageBtn.disabled = typeof busy === 'boolean' && busy;
    }
    if (bar) bar.hidden = !hasAccounts;
    if (box) {
      box.checked = Boolean(latestSnapshot && latestSnapshot.bridgeEnabled !== false);
      box.disabled = isBusy() || !latestSnapshot || Boolean(latestSnapshot.storageError);
    }
    if (note) {
      const status = latestSnapshot?.bridgeStatus;
      note.textContent = latestSnapshot?.storageError || (latestSnapshot?.bridgeEnabled ? BRIDGE_NOTES[status] : '') || '';
    }
  }

  function decorateAccounts() {
    const list = byId('siwcAccounts');
    if (!list) return;
    const rows = [...list.querySelectorAll('li[data-account-id]')];
    const latestSnapshot = quotaState.read();
    updateToolbar(rows.length > 0, latestSnapshot);
    if (!latestSnapshot || !rows.length) return;
    const byAccount = new Map((latestSnapshot.accounts || []).map(item => [item.accountId, item]));
    for (const item of rows) {
      const info = byAccount.get(item.dataset.accountId);
      const title = item.querySelector('.grow');
      const name = title?.querySelector('.name');
      if (!title || !name) continue;
      name.querySelector('.plan-tag')?.remove();
      title.querySelector('.quota-row')?.remove();
      item.querySelector('.quota-auth-btn')?.remove();
      if (!info || info.status !== 'connected' || !info.sharing) continue;
      if (info.planLabel) {
        const tag = document.createElement('span');
        tag.className = 'plan-tag';
        tag.textContent = info.planLabel;
        name.append(tag);
      }
      title.append(renderQuotaRow(info));
      if (quotaApi?.siwcQuotaAuthorize) {
        const authBtn = document.createElement('button');
        authBtn.type = 'button';
        authBtn.className = 'quiet quota-auth-btn';
        authBtn.disabled = isBusy();
        if (info.quotaAuthStatus === 'connected') {
          authBtn.textContent = '断开额度';
          authBtn.onclick = () => {
            refreshing = true;
            decorateAccounts();
            void quotaApi.siwcQuotaDisconnect(info.accountId)
              .then(quotaState.accept)
              .catch(err => { if (byId('status')) byId('status').textContent = err?.message || String(err); })
              .finally(() => { refreshing = false; decorateAccounts(); });
          };
        } else {
          authBtn.textContent = info.quotaAuthStatus === 'reauth_required' ? '重连额度' : '授权查额度';
          authBtn.onclick = () => {
            refreshing = true;
            decorateAccounts();
            void quotaApi.siwcQuotaAuthorize(info.accountId)
              .then(quotaState.accept)
              .catch(err => { if (byId('status')) byId('status').textContent = err?.message || String(err); })
              .finally(() => { refreshing = false; decorateAccounts(); });
          };
        }
        const firstBtn = item.querySelector('button');
        item.insertBefore(authBtn, firstBtn || null);
      }
    }
  }

  async function refreshQuota(force = false) {
    if (refreshing || !quotaApi?.siwcQuota) return;
    refreshing = true;
    decorateAccounts();
    try {
      quotaState.accept(await quotaApi.siwcQuota(force));
    } catch (error) { if (force) reportError(error); }
    finally {
      refreshing = false;
      decorateAccounts();
    }
  }

  byId('siwcQuotaRefresh')?.addEventListener('click', () => { void refreshQuota(true); });
  byId('siwcUsageLink')?.addEventListener('click', () => { void quotaApi?.siwcOpenUsage?.(); });
  byId('siwcCodexBridge')?.addEventListener('change', event => {
    if (!quotaApi?.siwcSetCodexBridge) return;
    const enabled = Boolean(event.target.checked);
    refreshing = true;
    byId('status').textContent = '';
    decorateAccounts();
    void quotaApi.siwcSetCodexBridge(enabled)
      .then(quotaState.accept)
      .catch(reportError)
      .finally(() => { refreshing = false; decorateAccounts(); });
  });

  window.siwcQuotaUi = {
    decorateAccounts,
    refreshQuota,
    isRefreshing: () => refreshing,
    canSetBridge: () => {
      const snapshot = quotaState.read();
      return Boolean(snapshot && !snapshot.storageError);
    },
  };

  quotaApi?.onSiwcQuotaChange?.(snapshot => {
    if (Array.isArray(snapshot?.accounts)) {
      if (quotaState.accept(snapshot)) decorateAccounts();
      return;
    }
    void refreshQuota(false);
  });
  window.addEventListener('focus', () => { void refreshQuota(false); });
  void refreshQuota(false);
})();
