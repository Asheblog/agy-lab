'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { encoded, fixture, payload, value } = require('./helpers/google-accounts.cjs');

function unidentified(refreshToken = 'fixture-refresh') {
  return encoded({ ...payload(undefined, refreshToken), auth_method: 'fixture', writer_id: 'fixture-writer' });
}

test('a login without an email keeps the saved list readable without guessing the current account', async t => {
  const { accounts, slot, storageFile, seedStore } = fixture(t);
  slot.value = unidentified();
  assert.deepEqual(await accounts.list(), { supported: true, identityMissing: true, accounts: [] });
  assert.equal(fs.existsSync(storageFile), false);

  const emails = ['first@example.test', 'second@example.test'];
  seedStore({ accounts: emails.map(email => ({ email, value: value(email, email) })) });
  const before = fs.readFileSync(storageFile);
  for (const login of [unidentified(), unidentified(emails[0]), value(''), value('   ')]) {
    slot.value = login;
    assert.deepEqual(await accounts.list(), { supported: true, identityMissing: true,
      accounts: emails.map(email => ({ email, current: false })) });
    assert.equal(slot.value, login);
    assert.deepEqual(fs.readFileSync(storageFile), before);
  }
  slot.value = value(emails[1], emails[1]);
  assert.deepEqual(await accounts.list(), { supported: true,
    accounts: emails.map(email => ({ email, current: email === emails[1] })) });
});

test('missing identity blocks mutations and automatic renewal until the native login is resolved', async t => {
  const refresh = t.mock.fn(async () => payload('saved@example.test', 'renewed'));
  const { accounts, seedStore, slot, storageFile, restart } = fixture(t, { refresh });
  const saved = payload('saved@example.test', 'shared');
  saved.token.expiry = '2000-01-01T00:00:00Z';
  seedStore({ accounts: [{ email: saved.id_token_email, value: encoded(saved) }] });
  const before = fs.readFileSync(storageFile);
  slot.value = unidentified('shared');
  await accounts.renewSavedAccounts();
  await assert.rejects(accounts.prepareAdd(), /缺少邮箱/);
  await assert.rejects(accounts.switchTo(saved.id_token_email), /缺少邮箱/);
  await assert.rejects(accounts.remove(saved.id_token_email), /缺少邮箱/);
  await assert.rejects(accounts.restore(payload(saved.id_token_email, 'replacement')), /缺少邮箱/);
  assert.equal(refresh.mock.callCount(), 0);
  assert.equal(restart.count, 0);
  assert.equal(slot.writes + slot.removals, 0);
  assert.deepEqual(fs.readFileSync(storageFile), before);

  slot.value = encoded({ token: null });
  await accounts.renewSavedAccounts();
  assert.equal(refresh.mock.callCount(), 1);
});

test('saved credentials still require an identity even if the current login lacks one', async t => {
  const { accounts, slot, seedStore, writes } = fixture(t);
  slot.value = unidentified();
  seedStore({ accounts: [{ email: 'saved@example.test', value: slot.value }] });
  await assert.rejects(accounts.list(), /无法读取已保存的 Google 账号/);
  assert.equal(writes(), 1);
});

test('an in-flight renewal cannot write back if the native identity becomes unknown', async t => {
  const email = 'saved@example.test';
  const { accounts, slot, seedStore, storageFile } = fixture(t, {
    refresh: async (_token, { onRotation }) => {
      slot.value = unidentified();
      await onRotation('rotated');
      return payload(email, 'rotated');
    },
  });
  const expired = payload(email, 'fixture-refresh');
  expired.token.expiry = '2000-01-01T00:00:00Z';
  seedStore({ accounts: [{ email, value: encoded(expired) }] });
  const before = fs.readFileSync(storageFile);
  await accounts.renewSavedAccounts();
  assert.equal(slot.value, unidentified());
  assert.deepEqual(fs.readFileSync(storageFile), before);
  assert.deepEqual((await accounts.list()).accounts, [{ email, current: false, needsRefresh: true }]);
});

test('a login losing its email while the service stops cannot be removed or overwritten', async t => {
  for (const action of ['prepareAdd', 'switchTo', 'remove']) {
    const { accounts, slot, restart } = fixture(t);
    slot.value = value('saved@example.test', 'saved');
    await accounts.list();
    slot.value = value('active@example.test', 'active');
    restart.gate = { then(done) { slot.value = unidentified(); done(); } };
    const target = action === 'remove' ? 'active@example.test' : 'saved@example.test';
    await assert.rejects(accounts[action](target), /缺少邮箱/);
    assert.equal(slot.value, unidentified());
    assert.equal(slot.writes + slot.removals, 0);
  }
});
