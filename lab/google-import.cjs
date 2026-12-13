'use strict';
// Parses bare refresh tokens and Google account JSON exported by Antigravity account tools.
// Messages never quote the input, since it holds long-lived credentials.

const { createHmac, randomBytes } = require('node:crypto');
const previewKey = randomBytes(32);
const MAX_BYTES = 1024 * 1024;
const TOKEN = /^[\x21-\x7e]{8,8192}$/;
const GOOGLE_REFRESH_PREFIX = /^1\//;
const API_KEY_PREFIX = /^(?:sk-|AIza|xox[baprs]-|ghp_|github_pat_)/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

function untypedRefreshToken(value) {
  if (!GOOGLE_REFRESH_PREFIX.test(value)) {
    throw new Error('无法识别为 Google Refresh Token，请检查内容或使用包含 refresh_token 的账号 JSON。');
  }
  return { refresh_token: value };
}

function textOf(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('请粘贴 Refresh Token 或账号 JSON。');
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('请使用 1 MB 以内的账号资料。');
  return text.trim();
}

function recordsOf(text) {
  const input = textOf(text);
  if (!/^[[{"]/.test(input)) return [untypedRefreshToken(input)];
  let data;
  try { data = JSON.parse(input); } catch { throw new Error('无法解析账号 JSON，请检查复制的内容。'); }
  if (typeof data === 'string') return [untypedRefreshToken(data.trim())];
  const rows = Array.isArray(data) ? data : Array.isArray(data?.accounts) ? data.accounts : [data];
  if (!rows.length) throw new Error('这份 JSON 中没有账号。');
  return rows;
}

function firstString(...values) {
  return values.find(value => typeof value === 'string' && value.trim())?.trim();
}

function fields(row) {
  if (typeof row === 'string') row = untypedRefreshToken(row.trim());
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('无法识别这条账号记录。');
  if (row.pending_oauth || row.pendingOAuth) {
    throw new Error('这是待授权账号，请使用「添加 Google 账号」完成 Google 登录。');
  }
  if (row.auth_method && row.auth_method !== 'consumer') throw new Error('仅支持个人 Google 账号登录备份。');
  const token = row.token && typeof row.token === 'object' && !Array.isArray(row.token) ? row.token : row;
  const refreshToken = firstString(row.refresh_token, row.refreshToken, token.refresh_token, token.refreshToken);
  const accessToken = firstString(row.access_token, row.accessToken, token.access_token, token.accessToken);
  const email = firstString(row.id_token_email, row.email, token.email);
  const idToken = firstString(row.id_token, token.id_token);
  if (!refreshToken) {
    if (accessToken || email) {
      throw new Error('这条记录缺少 refresh_token，请导出含 refresh_token 的账号资料。');
    }
    throw new Error('这条记录缺少 refresh_token。');
  }
  if (!TOKEN.test(refreshToken) || API_KEY_PREFIX.test(refreshToken) || refreshToken.startsWith('ya29.')) {
    throw new Error('Refresh Token 格式无效。');
  }
  if (accessToken && (!TOKEN.test(accessToken) || API_KEY_PREFIX.test(accessToken) || GOOGLE_REFRESH_PREFIX.test(accessToken))) {
    throw new Error('access_token 格式无效。');
  }
  if (email && !EMAIL.test(email)) throw new Error('账号邮箱格式无效。');
  return { refreshToken, accessToken, email: email?.toLowerCase(), idToken };
}

function preview(text, { selectionIds = false } = {}) {
  let rows;
  try { rows = recordsOf(text); } catch (error) { return [{ error: error.message }]; }
  const occurrences = new Map();
  return rows.map((row, index) => {
    try {
      const account = fields(row);
      const label = account.email || `账号 ${index + 1}`;
      if (!selectionIds) return { label };
      // Labels can collide or change after reordering. Never expose credentials or a stable token hash.
      const id = createHmac('sha256', previewKey).update(JSON.stringify(account)).digest('base64url');
      const occurrence = occurrences.get(id) ?? 0;
      occurrences.set(id, occurrence + 1);
      return { label, selectionId: `${id}.${occurrence}` };
    } catch (error) { return { error: error.message }; }
  });
}

module.exports = { MAX_BYTES, preview, recordsOf, fields };
