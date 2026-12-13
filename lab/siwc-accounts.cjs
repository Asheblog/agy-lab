'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createSiwcAuth, UNREADABLE_LOGIN, waitForSiwcOperation } = require('./siwc.cjs');

function createSiwcAccounts({ directory, encryption, createAuth = createSiwcAuth, lock }) {
  const indexFile = path.join(directory, 'chatgpt-accounts.json');
  const instances = new Map();
  const accountFile = id => path.join(directory, id === 'default' ? 'chatgpt-siwc.json' : `chatgpt-siwc-${id}.json`);
  const withIndex = (operation, signal) => lock ? lock(indexFile, operation, signal) : operation();
  function auth(id) {
    if (!instances.has(id)) instances.set(id, createAuth({ storageFile: accountFile(id), encryption }));
    return instances.get(id);
  }
  // One damaged login file must not hide or block the other accounts.
  function ifReadable(read, fallback) {
    try {
      return read();
    } catch (error) {
      if (error.code !== UNREADABLE_LOGIN) throw error;
      return fallback;
    }
  }
  const statusOf = id => ifReadable(() => auth(id).getStatus(), { status: 'unreadable', sharing: false });
  const isReadable = id => statusOf(id).status !== 'unreadable';
  function readIndex() {
    let contents;
    try {
      contents = fs.readFileSync(indexFile, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (fs.existsSync(accountFile('default')) && statusOf('default').status !== 'disconnected') {
        return { version: 1, active: 'default', ids: ['default'] };
      }
      return { version: 1, active: null, ids: [] };
    }
    try {
      const index = JSON.parse(contents);
      const validId = id => typeof id === 'string' && (id === 'default' ||
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id));
      if (index?.version !== 1 || !Array.isArray(index.ids) || !index.ids.every(validId) ||
          new Set(index.ids).size !== index.ids.length ||
          (index.ids.length ? !index.ids.includes(index.active) : index.active !== null)) throw new Error();
      return index;
    } catch {
      throw new Error('无法读取已保存的 ChatGPT 账号列表，原文件未更改。');
    }
  }
  function writeIndex(index) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = `${indexFile}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(index), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, indexFile);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  function requireAccount(index, id) {
    if (!index.ids.includes(id)) throw new Error('该 ChatGPT 账号已移除。');
    return auth(id);
  }
  function withAccount(id, signal, operation) {
    const initial = readIndex();
    const current = requireAccount(initial, id);
    if (!lock) return operation(current, initial);
    return lock(accountFile(id), () => {
      signal?.throwIfAborted();
      const index = readIndex();
      return operation(requireAccount(index, id), index);
    }, signal);
  }
  function list() {
    const index = readIndex();
    return index.ids.map(id => ({ id, active: index.active === id, ...statusOf(id) }));
  }
  function discard(id) {
    fs.rmSync(accountFile(id), { force: true });
    instances.delete(id);
  }
  async function add(options) {
    readIndex();
    const id = crypto.randomUUID();
    const current = auth(id);
    try {
      await current.signIn(options);
      const subject = current.getSubject();
      const added = await withIndex(() => {
        options?.signal?.throwIfAborted();
        const index = readIndex();
        if (index.ids.some(existing => ifReadable(() => auth(existing).getSubject()) === subject)) return false;
        index.ids.push(id);
        if (index.active === null) index.active = id;
        writeIndex(index);
        return true;
      }, options?.signal);
      if (!added) {
        await current.signOut();
        throw new Error('该 ChatGPT 账号已添加。请先在浏览器里切换到另一个 ChatGPT 账号，再添加。');
      }
    } catch (error) {
      discard(id);
      throw error;
    }
    return list();
  }
  async function signIn(id, options) {
    await withAccount(id, options?.signal, current => current.signIn(options));
    return list();
  }
  function setActive(id) {
    return withIndex(() => {
      const index = readIndex();
      requireAccount(index, id);
      index.active = id;
      writeIndex(index);
      return list();
    });
  }
  async function remove(id) {
    return withAccount(id, undefined, async (current, initial) => {
      const result = isReadable(id) ? await current.signOut()
        : { remoteRevoked: false, warning: '已移除本机记录；登录文件无法读取，未能撤销远端授权，请在 ChatGPT 设置中断开连接。' };
      const accounts = await withIndex(() => {
        const index = fs.existsSync(indexFile) ? readIndex() : initial;
        index.ids = index.ids.filter(existing => existing !== id);
        if (index.active === id) index.active = index.ids.find(isReadable) ?? index.ids[0] ?? null;
        writeIndex(index);
        discard(id);
        return list();
      });
      return { accounts, remoteRevoked: result.remoteRevoked, warning: result.warning };
    });
  }
  function getActiveAccount() {
    let active;
    try { ({ active } = readIndex()); } catch { return null; }
    if (active === null) return null;
    const info = statusOf(active);
    return { id: active, ...(info.account?.email ? { email: info.account.email } : {}) };
  }
  function requireActiveId() {
    const { active } = readIndex();
    if (active === null) throw new Error('请登录 ChatGPT。');
    return active;
  }
  function tokenFor(id, signal) {
    if (!lock) return auth(id).getAccessToken(signal);
    signal?.throwIfAborted();
    // A cancelled request must return immediately, while a rotation keeps its lock until written.
    return waitForSiwcOperation(withAccount(id, signal, current => current.getAccessToken()), signal);
  }
  async function getAccessToken(signal) {
    return tokenFor(requireActiveId(), signal);
  }
  async function getActiveCredentials(signal) {
    // Pin one index snapshot even if another process changes the active account mid-refresh.
    const accountId = requireActiveId();
    const email = statusOf(accountId).account?.email;
    const accessToken = await tokenFor(accountId, signal);
    return { accountId, email, accessToken };
  }
  return { list, add, signIn, setActive, remove, getAccessToken, getActiveAccount, getActiveCredentials };
}

module.exports = { createSiwcAccounts };
