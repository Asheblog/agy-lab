'use strict';

let googleAccounts = [];
let googleImportAvailable = false;
const googleAccountRows = new Map();

function googleAccountRow(email) {
  const row = document.createElement('li');
  const title = document.createElement('div');
  const name = document.createElement('div');
  const badge = document.createElement('span');
  const feedback = document.createElement('p');
  title.className = 'grow';
  name.className = 'name';
  badge.className = 'current';
  feedback.className = 'account-feedback';
  feedback.setAttribute('role', 'status');
  name.append(badge, document.createTextNode(email));
  title.append(name, feedback);

  let account;
  let switching = false;
  let hasSwitchMessage = false;
  const select = button('切换', async () => {
    const pending = account.refreshing || account.needsRefresh;
    switching = true;
    hasSwitchMessage = true;
    try {
      await runBusy(pending ? '正在续期并切换…' : '正在切换…', async () => {
        renderGoogleAccounts(await api.googleSwitch(email));
        feedback.textContent = account.current ? '已切换，主窗口会重新加载。' : '请在主窗口查看登录状态。';
      }, feedback);
    } finally { switching = false; }
  });
  const remove = button('移除', () => runBusy('正在移除…', async () => {
    const wasCurrent = account.current;
    renderGoogleAccounts(await api.googleRemove(email));
    $('status').textContent = wasCurrent
      ? `已移除 ${email}，主窗口已退出登录。` : `已移除 ${email}。`;
  }), 'quiet danger');
  row.append(title, select, remove);
  function update(next) {
    if (!switching && (account?.current !== next.current || (next.refreshing && !account?.refreshing) ||
        (account?.needsRefresh && !next.needsRefresh && !next.refreshError))) {
      hasSwitchMessage = false;
    }
    if (!hasSwitchMessage) feedback.textContent = next.refreshError || '';
    account = next;
    let label = '';
    if (account.current) label = '当前';
    else if (account.refreshing) label = '正在续期';
    else if (account.needsRefresh && !account.refreshError) label = $('googleIdentityNotice').hidden ? '待自动续期' : '待续期';
    badge.textContent = label;
    badge.hidden = !label;
    select.hidden = account.current;
  }
  return { row, update };
}

function renderGoogleAccounts(result) {
  $('googleSection').hidden = !result.supported;
  if (!result.supported) return;
  $('googleIdentityNotice').hidden = !result.identityMissing;
  if (typeof result.importAvailable === 'boolean') googleImportAvailable = result.importAvailable;
  $('googleImportOpen').hidden = !googleImportAvailable;
  if (!googleImportAvailable) {
    $('googleImport').hidden = true;
    $('googleImportOpen').setAttribute('aria-expanded', 'false');
  }
  googleAccounts = result.accounts;
  const list = $('googleAccounts');
  const emails = new Set(googleAccounts.map(account => account.email.toLowerCase()));
  for (const [email, view] of googleAccountRows) {
    if (emails.has(email)) continue;
    view.row.remove();
    googleAccountRows.delete(email);
  }
  googleAccounts.forEach((account, index) => {
    const key = account.email.toLowerCase();
    let view = googleAccountRows.get(key);
    if (!view) {
      view = googleAccountRow(account.email);
      googleAccountRows.set(key, view);
    }
    view.update(account);
    if (list.children[index] !== view.row) list.insertBefore(view.row, list.children[index] || null);
  });
  $('googleEmpty').hidden = googleAccounts.length > 0 || Boolean(result.identityMissing);
  updateControls();
}
async function refreshGoogleAccounts() {
  try { renderGoogleAccounts(await api.googleAccounts()); } catch (error) { reportError(error); }
}
$('googleAdd').onclick = () => runBusy('正在准备登录…', async () => {
  const hadCurrent = googleAccounts.some(account => account.current);
  renderGoogleAccounts(await api.googleAdd());
  $('status').textContent = hadCurrent
    ? '已保留当前账号。请在主窗口登录另一个 Google 账号，回到这里就能看到它。'
    : '请在主窗口登录 Google 账号。';
});

const backupInput = $('googleBackupText');
const backupRows = $('googleBackupRows');
const backupStatus = $('googleBackupStatus');
let fileContents = '';
const backup = globalThis.__agyLabUi.createGoogleImportPreview(api, renderBackupRows);

function resetBackup() {
  backup.invalidate();
  fileContents = '';
  backupInput.value = '';
  backupInput.placeholder = '粘贴 Refresh Token、Cockpit 导出的账号 JSON，或选择文件';
  $('googleBackupFile').value = '';
}
function showBackup(open) {
  resetBackup();
  $('googleImport').hidden = !open;
  $('googleImportOpen').setAttribute('aria-expanded', String(open));
  (open ? backupInput : $('googleImportOpen')).focus();
}
function renderBackupRows(rows, isSelected) {
  backupRows.replaceChildren(...rows.map((row, index) => {
    const label = document.createElement('label');
    label.className = 'check import-row' + (row.error ? ' error' : '');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = String(index);
    box.checked = isSelected(row);
    box.onchange = () => backup.select(index, box.checked);
    box.disabled = Boolean(row.error);
    const name = document.createElement('span');
    name.className = 'grow';
    name.textContent = row.label || `第 ${index + 1} 项`;
    const state = document.createElement('span');
    state.className = 'state';
    state.textContent = row.error || '待验证';
    label.append(box, name, state);
    return label;
  }));
  backupStatus.textContent = rows.length && rows.every(row => row.error)
    ? rows[0].error
    : rows.length > 1 ? '选择要导入的账号，再点「验证并导入」。' : '';
}
$('googleImportOpen').onclick = () => showBackup($('googleImport').hidden);
$('googleBackupCancel').onclick = () => showBackup(false);
backupInput.oninput = () => {
  fileContents = '';
  $('googleBackupFile').value = '';
  backupInput.placeholder = '粘贴 Refresh Token、Cockpit 导出的账号 JSON，或选择文件';
  backup.schedule(backupInput.value);
};
$('googleBackupChoose').onclick = () => $('googleBackupFile').click();
$('googleBackupFile').onchange = () => runBusy('正在读取文件…', async () => {
  const file = $('googleBackupFile').files[0];
  if (!file) return;
  resetBackup();
  if (file.size > 1024 * 1024) {
    backupStatus.textContent = '请选择 1 MB 以内的账号资料。';
  } else {
    fileContents = await file.text();
    backupInput.placeholder = file.name;
    await backup.preview(fileContents);
  }
  $('status').textContent = '';
});
$('googleBackupSubmit').onclick = () => runBusy('', async () => {
  const text = fileContents || backupInput.value;
  if (!text.trim()) {
    backupStatus.textContent = '请粘贴 Refresh Token、账号 JSON 或选择文件。';
    return;
  }
  const backupPreview = await backup.forSubmit(text);
  if (!backupPreview?.length) return;
  if (backupPreview.every(row => row.error)) {
    backupStatus.textContent = backupPreview[0].error;
    return;
  }
  const selectedBoxes = [...backupRows.querySelectorAll('input[type="checkbox"]:checked:enabled')];
  if (!selectedBoxes.length) {
    backupStatus.textContent = '请选择要导入的账号。';
    return;
  }
  const indexes = selectedBoxes.map(box => Number(box.value));
  $('status').textContent = '正在向 Google 验证账号…';
  const result = await api.googleBackupImport(text, indexes);
  renderGoogleAccounts(result);
  const results = new Map(result.results.map(item => [item.index, item]));
  let imported = 0;
  let failed = 0;
  for (const box of selectedBoxes) {
    const item = results.get(Number(box.value));
    const row = box.closest('.import-row');
    const state = row.querySelector('.state');
    if (!item) { failed++; state.textContent = '未导入'; continue; }
    if (item.error) {
      failed++;
      row.classList.add('error');
      state.textContent = item.error;
      continue;
    }
    imported++;
    row.classList.remove('error');
    row.classList.add('imported');
    box.checked = false;
    backup.select(Number(box.value), false);
    box.disabled = true;
    row.querySelector('.grow').textContent = item.email;
    state.textContent = item.current ? '当前账号' : '已导入';
  }
  if (result.results.length === 1) {
    const item = result.results[0];
    if (item.error) {
      backupStatus.textContent = item.error;
      $('status').textContent = item.error;
      return;
    }
    const current = result.accounts.find(account => account.current)?.email;
    const message = item.current
      ? `${item.email} 已是当前账号。`
      : current ? `已导入 ${item.email}，当前仍在使用 ${current}。` : `已导入 ${item.email}，点账号旁的「切换」即可使用。`;
    if (backupPreview.length === 1) showBackup(false);
    else backupStatus.textContent = message;
    $('status').textContent = message;
    return;
  }
  const message = failed
    ? `已导入 ${imported} 个账号，${failed} 个未导入。修正后可重试失败项。`
    : `已导入 ${imported} 个账号。`;
  backupStatus.textContent = message;
  $('status').textContent = message;
});
window.addEventListener('focus', () => { if (!busy) void refreshGoogleAccounts(); });
api.onGoogleRenewalChange(refreshGoogleAccounts);
void refreshGoogleAccounts();
