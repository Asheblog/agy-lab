'use strict';

// ChatGPT subscription accounts for the terminal: the desktop account logic with the system
// keychain in place of Electron safeStorage. Accounts are separate from desktop Lab's.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createSiwcAccounts } = require('./siwc-accounts.cjs');
const { SIWC_ISSUER } = require('./siwc.cjs');
const { createKeyringEncryption } = require('./cli-keyring.cjs');
const { withCliLock } = require('./cli-lock.cjs');
const {
  CHATGPT_USAGE_URL, QUOTA_STORAGE_UNREADABLE, createChatgptQuotaStore, formatResetCountdown, formatTokensCompact,
} = require('./chatgpt-quota.cjs');
const { createCodexQuotaBridge } = require('./codex-quota-bridge.cjs');

const USAGE = 'agy-lab chatgpt [list | quota [--local] | login [序号] | use <序号> | logout <序号>]';

function openUrl(href) {
  const target = new URL(href);
  if (target.origin !== SIWC_ISSUER) throw new Error('无效的 ChatGPT 授权地址。');
  process.stderr.write(`请在浏览器中完成 ChatGPT 授权：\n${target.href}\n`);
  const [command, args] = process.platform === 'darwin' ? ['open', [target.href]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', target.href]]
      : ['xdg-open', [target.href]];
  // The address is printed above, so a missing opener only means copying it by hand.
  const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

function createCliChatgpt(directory, {
  encryption = createKeyringEncryption(directory),
  openBrowser = openUrl,
  codexBridge,
} = {}) {
  const accounts = createSiwcAccounts({ directory: path.join(directory, 'chatgpt'), encryption, lock: withCliLock });
  const quotaStore = createChatgptQuotaStore({ file: path.join(directory, 'chatgpt-quota.json'), lock: withCliLock });
  const bridge = codexBridge ?? createCodexQuotaBridge();
  // Surfaces the keychain's own error; siwc only reports that secure storage is unavailable.
  let keyReady = false;
  const ready = async signal => {
    if (keyReady) return;
    await withCliLock(encryption.keyLockResource ?? path.join(directory, 'credential-key'), () => {
      if (keyReady) return;
      encryption.masterKey();
      keyReady = true;
    }, signal);
  };
  return {
    accounts,
    quotaStore,
    bridge,
    async getAccessToken(signal) {
      signal?.throwIfAborted();
      await ready(signal);
      return accounts.getAccessToken(signal);
    },
    async getActiveCredentials(signal) {
      signal?.throwIfAborted();
      await ready(signal);
      return accounts.getActiveCredentials(signal);
    },
    ready,
    openBrowser,
  };
}

function stateOf(status, sharing) {
  if (status === 'unreadable') return '登录文件无法读取，请 logout 后重新登录';
  if (status !== 'connected') return '需要重新登录';
  return sharing ? '' : '未授权订阅共享';
}

function briefQuotaOf(summary) {
  if (!summary || summary.status !== 'connected' || !summary.sharing) return '';
  const parts = [];
  if (summary.limitHitAt) parts.push('已触达限额');
  if (summary.fiveHour) {
    const pct = Math.round(summary.fiveHour.remainingFraction * 100);
    const reset = formatResetCountdown(summary.fiveHour.resetsAt);
    parts.push(reset ? `5h ${pct}% (${reset})` : `5h ${pct}%`);
  }
  if (summary.weekly) {
    const pct = Math.round(summary.weekly.remainingFraction * 100);
    const reset = formatResetCountdown(summary.weekly.resetsAt);
    parts.push(reset ? `周 ${pct}% (${reset})` : `周 ${pct}%`);
  }
  if (!parts.length) {
    const w5 = summary.localUsage?.window5h || {};
    const total5 = (w5.inputTokens || 0) + (w5.outputTokens || 0);
    if (w5.requests > 0) parts.push(`本机 5h ${formatTokensCompact(total5)} (${w5.requests}次)`);
  }
  return parts.join(' · ');
}

function describe(accounts, quotaStore) {
  if (!accounts.length) return '尚未登录 ChatGPT。运行 agy-lab chatgpt login 添加账号。';
  let summaries, storageError;
  try {
    if (quotaStore) summaries = new Map(quotaStore.summarizeAll(accounts).map(item => [item.accountId, item]));
  } catch (error) {
    if (error?.code !== QUOTA_STORAGE_UNREADABLE) throw error;
    storageError = error.message;
  }
  const lines = accounts.map((entry, index) => {
    const { id, active, status, sharing, account } = entry;
    const name = account?.email ?? account?.name ?? '未知账号';
    const quota = briefQuotaOf(summaries?.get(id));
    return [`${active ? '*' : ' '} ${index + 1}`, name, stateOf(status, sharing), quota].filter(Boolean).join('\t');
  });
  if (storageError) lines.push(storageError);
  return lines.join('\n');
}

function describeQuota(accounts, quotaStore, { snapshot, status }, localOnly) {
  if (!accounts.length) return '尚未登录 ChatGPT。运行 agy-lab chatgpt login 添加账号。';
  const summaries = quotaStore.summarizeAll(accounts, localOnly ? null : snapshot);
  const lines = summaries.map((item, index) => {
    const name = accounts[index].account?.email ?? accounts[index].account?.name ?? '未知账号';
    const title = `${item.active ? '*' : ' '} ${index + 1}\t${name}${item.planLabel ? ` [${item.planLabel}]` : ''}`;
    if (item.status !== 'connected' || !item.sharing) return `${title}\t${stateOf(item.status, item.sharing)}`;
    const details = [];
    if (item.limitHitAt) details.push('已触达限额');
    if (item.fiveHour) {
      const pct = Math.round(item.fiveHour.remainingFraction * 100);
      const reset = formatResetCountdown(item.fiveHour.resetsAt);
      details.push(reset ? `5h 剩余 ${pct}%（${reset} 后重置）` : `5h 剩余 ${pct}%`);
    }
    if (item.weekly) {
      const pct = Math.round(item.weekly.remainingFraction * 100);
      const reset = formatResetCountdown(item.weekly.resetsAt);
      details.push(reset ? `周剩余 ${pct}%（${reset} 后重置）` : `周剩余 ${pct}%`);
    }
    const w5 = item.localUsage?.window5h || {};
    const w7 = item.localUsage?.window7d || {};
    const total5 = (w5.inputTokens || 0) + (w5.outputTokens || 0);
    const total7 = (w7.inputTokens || 0) + (w7.outputTokens || 0);
    if (w5.requests > 0 || w7.requests > 0) {
      details.push(`本机 5h ${formatTokensCompact(total5)} (${w5.requests}次) / 7d ${formatTokensCompact(total7)} (${w7.requests}次)`);
    } else if (!details.length) {
      details.push('本机暂无调用');
    }
    if (item.codexAccountMismatch) details.push('本机 Codex 为其他账号');
    return `${title}\t${details.join(' · ')}`;
  });
  if (!localOnly && status === 'not_found') lines.push('提示：未检测到本机 Codex CLI，剩余百分比请查看官网用量页。');
  else if (!localOnly && status === 'unauthenticated') lines.push('提示：本机 Codex 未登录，剩余百分比请查看官网用量页。');
  lines.push(`官网用量页：${CHATGPT_USAGE_URL}`);
  return lines.join('\n');
}

function pick(accounts, value) {
  const index = Number(value);
  if (!Number.isInteger(index) || index < 1 || index > accounts.length) {
    throw new Error('请填写 agy-lab chatgpt list 中的账号序号。');
  }
  return accounts[index - 1].id;
}

async function withInterrupt(operation) {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('已取消 ChatGPT 登录。'));
  process.once('SIGINT', abort);
  try {
    return await operation(controller.signal);
  } finally {
    process.off('SIGINT', abort);
  }
}

async function runChatgptCommand(args, chatgpt, print = console.log) {
  const { accounts, openBrowser, quotaStore, bridge } = chatgpt;
  const [action = 'list', target, ...rest] = args;
  if (rest.length) throw new Error(USAGE);
  await chatgpt.ready();
  if (action === 'list' && target === undefined) return print(describe(accounts.list(), quotaStore));
  if (action === 'quota' && (target === undefined || target === '--local' || target === '--refresh')) {
    const list = accounts.list();
    const localOnly = target === '--local' || process.env.AGY_LAB_DISABLE_CODEX_QUOTA === '1' ||
      !quotaStore.getSettings().codexBridgeEnabled;
    const codex = localOnly || !list.some(item => item.status === 'connected' && item.sharing)
      ? { snapshot: null, status: 'disabled' }
      : await bridge.read({ force: target === '--refresh' });
    return print(describeQuota(list, quotaStore, codex, localOnly));
  }
  if (action === 'login') {
    const signIn = target === undefined
      ? signal => accounts.add({ signal, openBrowser })
      : signal => accounts.signIn(pick(accounts.list(), target), { signal, openBrowser, reconsent: true });
    return print(describe(await withInterrupt(signIn), quotaStore));
  }
  if (action === 'use' && target !== undefined) return print(describe(await accounts.setActive(pick(accounts.list(), target)), quotaStore));
  if (action === 'logout' && target !== undefined) {
    const id = pick(accounts.list(), target);
    const { accounts: remaining, warning } = await accounts.remove(id);
    try {
      await quotaStore?.removeAccount(id);
    } catch (error) {
      if (error?.code !== QUOTA_STORAGE_UNREADABLE) throw error;
      process.stderr.write(`${error.message}\n`);
    }
    if (warning) process.stderr.write(warning + '\n');
    return print(describe(remaining, quotaStore));
  }
  throw new Error(USAGE);
}

module.exports = { createCliChatgpt, runChatgptCommand };
