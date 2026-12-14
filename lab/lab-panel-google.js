'use strict';

// Shared Google multi-account management & passive quota table UI module.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, formatCompact, formatResetDate, makeText } = ui;

  function poolBuckets(groups, re) {
    const grp = (groups || []).find(g => re.test(String(g?.displayName || ''))
      || (g?.buckets || []).some(b => re.test(String(b?.bucketId || ''))));
    if (!grp) return null;
    const wk = (grp.buckets || []).find(b => b.window === 'weekly' || /weekly/i.test(b.bucketId || ''));
    const h5 = (grp.buckets || []).find(b => b !== wk);
    return { wk, h5 };
  }

  function renderQuotaPill(bucket, label, lang, txt, fromCache, liveFetchedAt) {
    if (!bucket) return null;
    const frac = bucket.effectiveFraction ?? bucket.remainingFraction;
    if (frac == null) return null;
    const pct = Math.round(frac * 100);
    const resetPassed = fromCache ? bucket.resetPassed : liveFetchedAt > 0 && frac < 1 &&
      liveFetchedAt < bucket.resetTimeMs && Date.now() >= bucket.resetTimeMs;
    if (!bucket.isReset && resetPassed) {
      return el('span', { className: 'agy-lab-qpill', dataset: { tone: 'muted' }, title: txt(
        `上次缓存（${pct}%）的重置时间已过，点刷新同步`, `Cached value (${pct}%) is past its reset time; click Refresh to sync`) },
      el('span', { className: 'agy-lab-muted', style: { fontSize: '10.5px' } }, label), el('span', null, txt('待同步', 'Stale')));
    }
    const pctText = `${bucket.isReset ? '≈' : ''}${pct}%`;
    const tone = frac < 0.1 ? 'critical' : frac < 0.25 ? 'warning' : 'ok';
    const resetText = formatResetDate(bucket.resetTimeMs, lang);
    const tip = bucket.isReset
      ? txt('已过上次记录的重置时间，切到此账号后将同步实时值', 'Reset time passed; live value syncs when active')
      : (resetText ? txt(`${label} 剩余 ${pctText} · ${resetText} 重置`, `${label} ${pctText} · resets ${resetText}`) : '');
    return el('span', { className: 'agy-lab-qpill', dataset: { tone }, title: tip || undefined },
      el('span', { className: 'agy-lab-muted', style: { fontSize: '10.5px' } }, label),
      el('span', null, pctText),
      el('span', { className: 'agy-lab-qpill-bar', style: { width: `${pct}%` } }));
  }

  function renderPoolCell(groups, re, lang, txt, fromCache, liveFetchedAt) {
    const pair = poolBuckets(groups, re);
    if (!pair) return el('span', { className: 'agy-lab-muted' }, '-');
    const pills = [
      renderQuotaPill(pair.wk, txt('周', '7d'), lang, txt, fromCache, liveFetchedAt),
      renderQuotaPill(pair.h5, '5h', lang, txt, fromCache, liveFetchedAt),
    ].filter(Boolean);
    return pills.length ? el('span', { className: 'agy-lab-qpills' }, pills) : el('span', { className: 'agy-lab-muted' }, '-');
  }

  function mountGoogleAccounts(container, { api = ui.createLabApi(), lang = 'zh-CN', quotaOverlay = null, onChanged = null } = {}) {
    if (!api) return { destroy() {}, refresh() {}, updateQuota() {} };
    const txt = makeText(lang);
    let destroyed = false;
    let busy = false;
    let state = { supported: false, accounts: [], importAvailable: false, identityMissing: false };
    let overlay = quotaOverlay;
    let fileContents = '';
    const backup = ui.createGoogleImportPreview(api, renderBackupRows);

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack', dataset: { testid: 'agy-lab-google-section' } });
    const titleEl = el('h2', { className: 'agy-lab-section-title' }, txt('Google 账号', 'Google Accounts'));
    const importOpenBtn = btn(txt('导入 RT / JSON…', 'Import RT / JSON…'), () => showBackup(importDrawer.hidden), '', { hidden: true });
    const addBtn = btn(txt('添加账号', 'Add account'), () => void handleAdd(), 'primary');
    const sectionHead = el('div', { className: 'agy-lab-section-head' },
      titleEl,
      el('div', { className: 'agy-lab-toolbar' }, importOpenBtn, addBtn));
    const identityNotice = el('div', { className: 'agy-lab-status', role: 'status', hidden: true }, txt(
      '当前 Google 登录记录缺少邮箱，账号列表暂时只读。请在主窗口重新登录后再试。',
      'The current Google sign-in has no email address. Saved accounts are read-only until you sign in again in the main window.'));
    const bodyHost = el('div', null);
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });

    const backupInput = el('textarea', {
      className: 'agy-lab-textarea',
      rows: 3,
      spellcheck: false,
      autocomplete: 'off',
      placeholder: txt('粘贴 Refresh Token、Cockpit 导出的账号 JSON，或选择文件', 'Paste Refresh Token, account JSON, or choose a file'),
    });
    const backupFile = el('input', { type: 'file', accept: '.json,.txt,application/json,text/plain', hidden: true });
    const backupRows = el('div', { className: 'agy-lab-import-rows', role: 'group' });
    const backupStatus = el('div', { className: 'agy-lab-status', role: 'status' });
    const chooseBtn = btn(txt('选择文件…', 'Choose file…'), () => backupFile.click());
    const cancelBtn = btn(txt('关闭', 'Close'), () => showBackup(false), 'ghost');
    const submitBtn = btn(txt('验证并导入', 'Verify & import'), () => void handleImportSubmit(), 'primary');
    const importDrawer = el('div', { className: 'agy-lab-drawer', hidden: true },
      el('div', { className: 'agy-lab-muted' }, txt('Refresh Token 或账号 JSON', 'Refresh Token or account JSON')),
      backupInput,
      backupFile,
      backupRows,
      backupStatus,
      el('div', { className: 'agy-lab-toolbar', style: { justifyContent: 'flex-end' } }, chooseBtn, cancelBtn, submitBtn));

    const card = el('div', { className: 'agy-lab-card' }, bodyHost, importDrawer);
    root.append(sectionHead, identityNotice, card, statusEl);
    container.replaceChildren(root);

    function syncDisabled() {
      const disabled = busy || state.identityMissing;
      root.querySelectorAll('button, textarea, input[type="file"]').forEach(node => { node.disabled = disabled; });
      cancelBtn.disabled = busy;
      backupRows.inert = disabled;
    }

    async function runBusy(message, fn, statusNode = statusEl) {
      if (busy || destroyed) return;
      busy = true;
      syncDisabled();
      statusNode.textContent = message;
      try {
        await fn();
      } catch (error) {
        statusNode.textContent = cleanError(error);
      } finally {
        busy = false;
        if (!destroyed) syncDisabled();
      }
    }

    function resetBackup() {
      backup.invalidate();
      fileContents = '';
      backupInput.value = '';
      backupInput.placeholder = txt('粘贴 Refresh Token、Cockpit 导出的账号 JSON，或选择文件', 'Paste Refresh Token, account JSON, or choose a file');
      backupFile.value = '';
    }

    function showBackup(open) {
      resetBackup();
      importDrawer.hidden = !open;
      importOpenBtn.setAttribute('aria-expanded', String(open));
      if (open) backupInput.focus();
    }

    function renderBackupRows(rows, isSelected) {
      backupRows.replaceChildren(...rows.map((row, index) => {
        const box = el('input', { type: 'checkbox', value: String(index), checked: isSelected(row), disabled: Boolean(row.error) });
        box.addEventListener('change', () => backup.select(index, box.checked));
        return el('label', { className: `agy-lab-check agy-lab-import-row${row.error ? ' error' : ''}` },
          box,
          el('span', { className: 'agy-lab-grow', style: { fontWeight: '500' } }, row.label || txt(`第 ${index + 1} 项`, `Item ${index + 1}`)),
          el('span', { className: 'agy-lab-import-state' }, row.error || txt('待验证', 'Pending')));
      }));
      backupStatus.textContent = rows.length && rows.every(r => r.error)
        ? rows[0].error
        : (rows.length > 1 ? txt('选择要导入的账号，再点「验证并导入」。', 'Select accounts to import, then click Verify & import.') : '');
    }

    backupInput.addEventListener('input', () => {
      fileContents = '';
      backupFile.value = '';
      backup.schedule(backupInput.value);
    });
    backupFile.addEventListener('change', () => {
      const file = backupFile.files?.[0];
      if (!file) return;
      void runBusy(txt('正在读取文件…', 'Reading file…'), async () => {
        resetBackup();
        if (file.size > 1024 * 1024) {
          backupStatus.textContent = txt('请选择 1 MB 以内的账号资料。', 'Please choose a file under 1 MB.');
        } else {
          fileContents = await file.text();
          backupInput.placeholder = file.name;
          await backup.preview(fileContents);
        }
        statusEl.textContent = '';
      });
    });

    async function handleImportSubmit() {
      await runBusy('', async () => {
        const text = fileContents || backupInput.value;
        if (!text.trim()) {
          backupStatus.textContent = txt('请粘贴 Refresh Token、账号 JSON 或选择文件。', 'Paste a Refresh Token, JSON, or choose a file.');
          return;
        }
        const backupPreview = await backup.forSubmit(text);
        if (destroyed || !backupPreview?.length) return;
        if (backupPreview.every(r => r.error)) {
          backupStatus.textContent = backupPreview[0].error;
          return;
        }
        const selectedBoxes = [...backupRows.querySelectorAll('input[type="checkbox"]:checked:enabled')];
        if (!selectedBoxes.length) {
          backupStatus.textContent = txt('请选择要导入的账号。', 'Select at least one account.');
          return;
        }
        statusEl.textContent = txt('正在向 Google 验证账号…', 'Verifying with Google…');
        const result = await api.googleBackupImport(text, selectedBoxes.map(b => Number(b.value)));
        applyState(result);
        const byIndex = new Map(result.results.map(item => [item.index, item]));
        let imported = 0;
        let failed = 0;
        for (const box of selectedBoxes) {
          const item = byIndex.get(Number(box.value));
          const rowEl = box.closest('.agy-lab-import-row');
          const st = rowEl?.querySelector('.agy-lab-import-state');
          if (!item || item.error) {
            failed += 1;
            rowEl?.classList.add('error');
            if (st) st.textContent = item?.error || txt('未导入', 'Not imported');
            continue;
          }
          imported += 1;
          rowEl?.classList.remove('error');
          rowEl?.classList.add('imported');
          box.checked = false;
          backup.select(Number(box.value), false);
          box.disabled = true;
          const nameSpan = rowEl?.querySelector('.agy-lab-grow');
          if (nameSpan) nameSpan.textContent = item.email;
          if (st) st.textContent = item.current ? txt('当前账号', 'Active') : txt('已导入', 'Imported');
        }
        if (result.results.length === 1) {
          const item = result.results[0];
          if (item.error) { backupStatus.textContent = item.error; statusEl.textContent = item.error; return; }
          const current = result.accounts.find(a => a.current)?.email;
          const msg = item.current
            ? txt(`${item.email} 已是当前账号。`, `${item.email} is already active.`)
            : (current ? txt(`已导入 ${item.email}，当前仍在使用 ${current}。`, `Imported ${item.email}; still using ${current}.`)
              : txt(`已导入 ${item.email}，点击「切换」即可使用。`, `Imported ${item.email}; click Switch to activate.`));
          if (backupPreview.length === 1) showBackup(false);
          else backupStatus.textContent = msg;
          statusEl.textContent = msg;
        } else {
          const msg = failed
            ? txt(`已导入 ${imported} 个账号，${failed} 个未导入。`, `Imported ${imported}, ${failed} failed.`)
            : txt(`已导入 ${imported} 个账号。`, `Imported ${imported} accounts.`);
          backupStatus.textContent = msg;
          statusEl.textContent = msg;
        }
        onChanged?.();
      });
    }

    async function handleAdd() {
      await runBusy(txt('正在准备登录…', 'Preparing sign-in…'), async () => {
        const hadCurrent = state.accounts.some(a => a.current);
        applyState(await api.googleAdd());
        statusEl.textContent = hadCurrent
          ? txt('已保留当前账号。请在主窗口登录另一个 Google 账号，回到这里即可看到它。', 'Current account kept. Sign in to another Google account in the main window.')
          : txt('请在主窗口登录 Google 账号。', 'Sign in to Google in the main window.');
        onChanged?.();
      });
    }

    function accountBadges(acct, isLive, plan) {
      const nodes = [];
      if (isLive) nodes.push(el('span', { className: 'agy-lab-pill', dataset: { tone: 'active' } }, txt('当前', 'Active')));
      if (plan) nodes.push(el('span', { className: 'agy-lab-pill' }, plan));
      if (acct.refreshError) nodes.push(el('span', { className: 'agy-lab-pill', dataset: { tone: 'critical' }, title: acct.refreshError }, txt('续期失败', 'Refresh failed')));
      else if (acct.refreshing) nodes.push(el('span', { className: 'agy-lab-pill' }, txt('续期中', 'Refreshing')));
      else if (acct.needsRefresh) nodes.push(el('span', { className: 'agy-lab-pill', dataset: { tone: 'warning' } }, txt('待续期', 'Needs refresh')));
      return nodes;
    }

    function makeAccountActions(acct) {
      const email = acct.email;
      const items = [];
      if (!acct.current) {
        items.push(btn(txt('切换', 'Switch'), () => {
          const pending = acct.refreshing || acct.needsRefresh;
          void runBusy(pending ? txt('正在续期并切换…', 'Refreshing & switching…') : txt('正在切换…', 'Switching…'), async () => {
            const next = await api.googleSwitch(email);
            applyState(next);
            const updated = next.accounts?.find(a => a.email.toLowerCase() === email.toLowerCase());
            statusEl.textContent = updated?.current
              ? txt('已切换，主窗口会重新加载。', 'Switched; main window will reload.')
              : txt('请在主窗口查看登录状态。', 'Check sign-in status in the main window.');
            onChanged?.();
          });
        }, 'ghost'));
      }
      items.push(btn(txt('移除', 'Remove'), () => {
        void runBusy(txt('正在移除…', 'Removing…'), async () => {
          const wasCurrent = acct.current;
          applyState(await api.googleRemove(email));
          statusEl.textContent = wasCurrent
            ? txt(`已移除 ${email}，主窗口已退出登录。`, `Removed ${email}; signed out.`)
            : txt(`已移除 ${email}。`, `Removed ${email}.`);
          onChanged?.();
        });
      }, 'ghost danger'));
      return el('div', { className: 'agy-lab-toolbar', style: { justifyContent: 'flex-end' } }, items);
    }

    function renderAccounts() {
      root.hidden = !state.supported;
      if (!state.supported) return;
      identityNotice.hidden = !state.identityMissing;
      importOpenBtn.hidden = !state.importAvailable;
      if (!state.importAvailable && !importDrawer.hidden) showBackup(false);
      titleEl.textContent = state.accounts.length
        ? txt(`Google 账号 (${state.accounts.length})`, `Google Accounts (${state.accounts.length})`)
        : txt('Google 账号', 'Google Accounts');

      if (!state.accounts.length) {
        const emptyText = state.identityMissing ? txt('暂无已保存的 Google 账号。', 'No saved Google accounts.')
          : txt('在主窗口登录 Google 后，账号会显示在这里。', 'Sign in to Google in the main window to manage accounts here.');
        bodyHost.replaceChildren(el('div', { className: 'agy-lab-empty' }, emptyText));
        syncDisabled();
        return;
      }

      if (overlay) {
        const capEmail = state.identityMissing ? '' : String(overlay.capEmail || '').trim().toLowerCase();
        const resolvedRows = state.accounts.map(acct => {
          const key = acct.email.trim().toLowerCase();
          const cached = overlay.byEmail?.get(key) || null;
          const isLive = Boolean(acct.current || (capEmail && key === capEmail));
          const hasLive = Boolean(capEmail && key === capEmail && overlay.liveGroups?.length);
          const groups = hasLive ? overlay.liveGroups : (cached?.groups || []);
          const plan = isLive ? (overlay.capPlan || cached?.planName || '') : (cached?.planName || '');
          const usage = overlay.usageByEmail?.get(key) || null;
          return { acct, key, cached, isLive, hasLive, groups, plan, usage };
        });
        const hasArgon = resolvedRows.some(r => Boolean(poolBuckets(r.groups, /argon/i)));
        const table = el('div', { className: 'agy-lab-table-wrap', dataset: { testid: 'agy-lab-google-accounts-quota' } },
          el('table', { className: 'agy-lab-table' },
            el('thead', null, el('tr', null,
              el('th', null, txt('账号', 'Account')),
              el('th', null, 'Gemini'),
              el('th', null, 'Claude / GPT'),
              hasArgon && el('th', null, 'Argon'),
              el('th', { className: 'numeric' }, txt('近 7 天用量', 'Local 7d')),
              el('th', { className: 'numeric' }, txt('操作', 'Actions')))),
            el('tbody', null, ...resolvedRows.map(({ acct, key, cached, isLive, hasLive, groups, plan, usage }) => {
              let subText = null;
              if (acct.refreshError) {
                subText = el('div', { className: 'agy-lab-error-text' }, acct.refreshError);
              } else if (!hasLive && cached?.syncedAtMs) {
                const date = formatResetDate(cached.syncedAtMs, lang);
                const label = isLive ? txt(`缓存于 ${date}`, `Cached ${date}`) : txt(`上次同步 ${date}`, `Synced ${date}`);
                subText = el('div', { className: 'agy-lab-sub' }, label);
              } else if (!isLive && !state.identityMissing) {
                subText = el('div', { className: 'agy-lab-sub' }, txt('切到此账号后自动同步额度', 'Quota syncs once active'));
              }
              const fmtMoney = overlay.formatMoney || (v => `$${Number(v).toFixed(2)}`);
              return el('tr', { dataset: { testid: `agy-lab-google-row-${key}` } },
                el('td', null, el('div', { className: 'agy-lab-name' }, el('span', null, acct.email), accountBadges(acct, isLive, plan)), subText),
                el('td', null, renderPoolCell(groups, /gemini/i, lang, txt, !hasLive, overlay.liveFetchedAt)),
                el('td', null, renderPoolCell(groups, /claude|gpt|\b3p\b/i, lang, txt, !hasLive, overlay.liveFetchedAt)),
                hasArgon && el('td', null, renderPoolCell(groups, /argon/i, lang, txt, !hasLive, overlay.liveFetchedAt)),
                el('td', { className: 'numeric' }, usage
                  ? el('div', null,
                      el('div', null, `${formatCompact(usage.tokens)} · ${usage.requests} ${txt('次', 'req')}`),
                      usage.cost > 0 && el('div', { className: 'agy-lab-sub' }, fmtMoney(usage.cost)))
                  : el('span', { className: 'agy-lab-muted' }, '-')),
                el('td', { className: 'numeric' }, makeAccountActions(acct)));
            }))));
        bodyHost.replaceChildren(table);
      } else {
        const list = el('ul', { className: 'agy-lab-list' }, ...state.accounts.map(acct => el('li', { className: 'agy-lab-row' },
          el('div', { className: 'agy-lab-grow' },
            el('div', { className: 'agy-lab-name' }, el('span', null, acct.email), accountBadges(acct, acct.current, '')),
            acct.refreshError && el('div', { className: 'agy-lab-error-text' }, acct.refreshError)),
          makeAccountActions(acct))));
        bodyHost.replaceChildren(list);
      }
      syncDisabled();
    }

    function applyState(next) {
      if (!next || destroyed) return;
      state = {
        supported: Boolean(next.supported),
        identityMissing: Boolean(next.identityMissing),
        accounts: Array.isArray(next.accounts) ? next.accounts : [],
        importAvailable: typeof next.importAvailable === 'boolean' ? next.importAvailable : state.importAvailable,
      };
      renderAccounts();
    }

    async function refresh() {
      if (destroyed) return;
      try { applyState(await api.googleAccounts()); }
      catch (error) { if (!destroyed) statusEl.textContent = cleanError(error); }
    }

    const onFocus = () => { if (!busy && !destroyed) void refresh(); };
    window.addEventListener('focus', onFocus);
    const offRenewal = api.onGoogleRenewalChange?.(() => { void refresh(); });
    void refresh();

    return {
      refresh,
      updateQuota(nextOverlay) {
        overlay = nextOverlay || null;
        if (!destroyed && state.supported) renderAccounts();
      },
      destroy() {
        destroyed = true;
        backup.invalidate();
        window.removeEventListener('focus', onFocus);
        if (typeof offRenewal === 'function') offRenewal();
      },
    };
  }


  Object.assign(ui, { mountGoogleAccounts });
})();
