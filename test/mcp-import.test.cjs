'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectMcpJson, importMcpJson, ensureMcpConfigDir } = require('../lab/mcp-import.cjs');
const { prepareMcpSync } = require('../lab/mcp-sync.cjs');

const wrap = mcpServers => JSON.stringify({ mcpServers });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'Lab');
  const directory = path.join(profile, 'gemini', 'config');
  return { root, profile, directory, file: path.join(directory, 'mcp_config.json') };
}

test('preview exposes only metadata; selected imports preserve existing settings', t => {
  const { file, profile, directory } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  const existing = { mcpServers: { existing: { command: 'original' } }, otherSetting: true };
  fs.writeFileSync(file, JSON.stringify(existing));
  const local = { command: 'npx', args: ['mcp-fixture-package'], env: { EMPTY: '', FIXTURE: '${env:MY_VARIABLE}' } };
  const remote = { url: 'https://service.invalid/mcp', headers: { 'X-Example': '${SOME_VARIABLE}' } };
  const text = wrap({ local, remote, existing: { command: 'replacement' } });
  const { servers, contentId } = inspectMcpJson(text, profile);
  assert.deepEqual(servers, [
    { name: 'local', transport: 'npx', existsInLab: false, defaultSelected: true },
    { name: 'remote', transport: 'https://service.invalid', existsInLab: false, defaultSelected: true },
    { name: 'existing', transport: 'replacement', existsInLab: true, defaultSelected: false },
  ]);
  assert.throws(() => importMcpJson(text, contentId, ['local', 'existing'], profile), /不会覆盖/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), existing);
  assert.deepEqual(importMcpJson(text, contentId, ['remote', 'local'], profile), { imported: ['remote', 'local'] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...existing, mcpServers: { ...existing.mcpServers, remote, local } });
  assert.deepEqual(fs.readdirSync(directory), ['mcp_config.json']);
});

test('unsafe values are blocked without echoing the values', t => {
  const { file, profile } = fixture(t);
  const inputs = [
    { command: 'tool', env: { FIXTURE: 'example-literal' } },
    { url: 'https://service.invalid/mcp', headers: { 'X-Example': 'example-literal' } },
    { url: 'https://fixture:example-literal@service.invalid' },
    { url: 'https://service.invalid?example-literal' },
    { url: 'https://service.invalid#example-literal' },
    { command: 'tool', args: ['--api-key', 'example-literal'] },
    { command: 'tool', args: ['--token=example-literal'] },
    { command: 'tool', auth: { example: 'example-literal' } },
    { command: 'tool', alwaysAllow: ['action'] },
  ];
  for (const entry of inputs) {
    const text = wrap({ sample: entry });
    const summary = inspectMcpJson(text, profile);
    assert.ok(summary.servers[0].blockedReason);
    assert.doesNotMatch(JSON.stringify(summary), /example-literal/);
    assert.throws(() => importMcpJson(text, summary.contentId, ['sample'], profile));
    assert.equal(fs.existsSync(file), false);
  }
});

test('same service names and preview summaries cannot commit different MCP commands', t => {
  const { file, profile } = fixture(t);
  const first = wrap({ sample: { command: 'tool', args: ['previewed'] }, omitted: { command: 'other' } });
  const second = first.replace('previewed', 'new-file');
  const preview = inspectMcpJson(first, profile);
  assert.deepEqual(inspectMcpJson(second, profile).servers, preview.servers);
  assert.throws(() => importMcpJson(second, preview.contentId, ['sample'], profile), /重新预览/);
  assert.equal(fs.existsSync(profile), false);

  importMcpJson(first, preview.contentId, ['sample'], profile);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    mcpServers: { sample: { command: 'tool', args: ['previewed'] } },
  });
});

test('merges an editor save made immediately before capturing the live config', t => {
  const { file, profile, directory } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(file, wrap({ existing: { command: 'fixture' } }));
  const editor = wrap({ existing: { command: 'fixture' }, saved: { command: 'editor' } });
  const imported = { command: 'import' };
  const input = wrap({ imported });
  const { contentId } = inspectMcpJson(input, profile);
  const rename = fs.renameSync;
  let edited = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === file && !edited) {
      edited = true;
      const editorFile = path.join(directory, 'editor.tmp');
      fs.writeFileSync(editorFile, editor);
      rename(editorFile, file);
    }
    return rename(from, to);
  });

  assert.deepEqual(importMcpJson(input, contentId, ['imported'], profile), { imported: ['imported'] });
  assert.equal(edited, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { mcpServers: { ...JSON.parse(editor).mcpServers, imported } });
  assert.deepEqual(fs.readdirSync(directory), ['mcp_config.json']);
});

test('preserves both configurations when another editor publishes into the live path', t => {
  const { file, profile, directory } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  const previous = wrap({ existing: { command: 'fixture' } });
  const editor = wrap({ saved: { command: 'editor' } });
  fs.writeFileSync(file, previous);
  const input = wrap({ imported: { command: 'import' } });
  const { contentId } = inspectMcpJson(input, profile);
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === file && !fs.existsSync(file)) fs.writeFileSync(file, editor);
    return link(from, to);
  });

  let recoveryPath;
  assert.throws(() => importMcpJson(input, contentId, ['imported'], profile), error => {
    const match = /本次导入取消。 另一份配置已保留在 (.+)$/.exec(error.message);
    recoveryPath = match?.[1];
    return Boolean(recoveryPath);
  });
  assert.equal(fs.readFileSync(file, 'utf8'), editor);
  assert.equal(fs.readFileSync(recoveryPath, 'utf8'), previous);
});

test('preserves late in-place edits on the captured original', { skip: process.platform === 'win32' }, t => {
  const { file, profile, directory } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  const existing = { command: 'fixture' };
  const imported = { command: 'import' };
  const editor = wrap({ edited: { command: 'editor' } });
  fs.writeFileSync(file, wrap({ existing }));
  const input = wrap({ imported });
  const { contentId } = inspectMcpJson(input, profile);
  const editorFd = fs.openSync(file, 'r+');
  t.after(() => fs.closeSync(editorFd));
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to === file) {
      fs.ftruncateSync(editorFd, 0);
      fs.writeFileSync(editorFd, editor);
    }
  });

  let recoveryPath;
  assert.throws(() => importMcpJson(input, contentId, ['imported'], profile), error => {
    const match = /已导入，但同时检测到其他修改。 另一份配置已保留在 (.+)$/.exec(error.message);
    recoveryPath = match?.[1];
    return Boolean(recoveryPath);
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { mcpServers: { existing, imported } });
  assert.equal(fs.readFileSync(recoveryPath, 'utf8'), editor);
});

test('startup restores a captured MCP config left by an interrupted import', t => {
  const { file, profile, directory, root } = fixture(t);
  const staging = path.join(directory, '.agy-lab-mcp-import');
  const previous = wrap({ existing: { command: 'fixture' } });
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, 'previous.json'), previous);
  fs.writeFileSync(path.join(staging, 'next.json'), wrap({ imported: { command: 'import' } }));

  assert.equal(prepareMcpSync({ userData: profile, originalGeminiDir: path.join(root, 'original') }).active, 'separate');
  assert.equal(fs.readFileSync(file, 'utf8'), previous);
  assert.deepEqual(fs.readdirSync(directory), ['mcp_config.json']);
});

test('startup stops before syncing when MCP import recovery fails', t => {
  const { profile, directory, root } = fixture(t);
  const staging = path.join(directory, '.agy-lab-mcp-import');
  const original = path.join(root, 'original');
  fs.mkdirSync(staging, { recursive: true });
  fs.mkdirSync(original);
  fs.mkdirSync(path.join(staging, 'previous.json'));
  fs.writeFileSync(path.join(profile, 'mcp-sync.json'), JSON.stringify({ mode: 'shared' }));
  const errors = [];
  const dialog = { showErrorBox: (_title, message) => errors.push(message) };

  assert.equal(prepareMcpSync({ userData: profile, originalGeminiDir: original, dialog }), undefined);
  assert.match(errors[0], /导入备份不是普通文件/);
  assert.equal(fs.statSync(path.join(staging, 'previous.json')).isDirectory(), true);
  assert.equal(fs.existsSync(path.join(directory, 'mcp_config.json')), false);
});

for (const code of ['ENOTSUP', 'EXDEV']) {
  test(`publishes without hard links (${code}) and keeps existing JSONC`, t => {
    const { file, profile, directory } = fixture(t);
    fs.mkdirSync(directory, { recursive: true });
    const note = '\r\n    // Existing service note\r\n    "old" : {"command":"keep"},\r\n  },\r\n}\r\n';
    fs.writeFileSync(file, '\uFEFF{\r\n  "mcpServers": {' + note);
    const input = wrap({ imported: { command: 'import' } });
    const { contentId } = inspectMcpJson(input, profile);
    t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('hard links unavailable'), { code }); });

    assert.deepEqual(importMcpJson(input, contentId, ['imported'], profile), { imported: ['imported'] });
    assert.ok(fs.readFileSync(file, 'utf8').endsWith(note));
    assert.equal(inspectMcpJson(input, profile).servers[0].existsInLab, true);
    assert.deepEqual(fs.readdirSync(directory), ['mcp_config.json']);
  });
}

test('creates a first MCP config when hard links are unavailable', t => {
  const { file, profile, directory } = fixture(t);
  const imported = { command: 'fixture' };
  const input = wrap({ imported });
  const { contentId } = inspectMcpJson(input, profile);
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('hard links unavailable'), { code: 'ENOTSUP' }); });

  assert.deepEqual(importMcpJson(input, contentId, ['imported'], profile), { imported: ['imported'] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { mcpServers: { imported } });
  assert.deepEqual(fs.readdirSync(directory), ['mcp_config.json']);
});

test('without hard links, another editor can win publication without losing either configuration', t => {
  const { file, profile, directory } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  const previous = wrap({ existing: { command: 'fixture' } });
  const editor = wrap({ saved: { command: 'editor' } });
  fs.writeFileSync(file, previous);
  const input = wrap({ imported: { command: 'import' } });
  const { contentId } = inspectMcpJson(input, profile);
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('hard links unavailable'), { code: 'EXDEV' }); });
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    if (target === file && flags === 'ax') {
      const writer = open(file, 'wx');
      try { fs.writeFileSync(writer, editor); } finally { fs.closeSync(writer); }
    }
    return open(target, flags, ...args);
  });

  let backup;
  assert.throws(() => importMcpJson(input, contentId, ['imported'], profile), error => {
    backup = /另一份配置已保留在 (.+)$/.exec(error.message)?.[1];
    return Boolean(backup);
  });
  assert.equal(fs.readFileSync(file, 'utf8'), editor);
  assert.equal(fs.readFileSync(backup, 'utf8'), previous);
});

test('startup completes an owned interrupted fallback copy and preserves the captured config', t => {
  const { file, profile, directory, root } = fixture(t);
  const staging = path.join(directory, '.agy-lab-mcp-import');
  const previous = wrap({ existing: { command: 'fixture' } });
  const input = wrap({ imported: { command: 'import' } });
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(file, previous);
  const { contentId } = inspectMcpJson(input, profile);
  const open = fs.openSync;
  const write = fs.writeFileSync;
  let destination;
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('hard links unavailable'), { code: 'EXDEV' }); });
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    const fd = open(target, flags, ...args);
    if (target === file && flags === 'ax') destination = fd;
    return fd;
  });
  t.mock.method(fs, 'writeFileSync', (target, data, ...args) => {
    if (destination !== undefined && target === destination) {
      destination = undefined;
      write(target, data.subarray(0, 22));
      throw Object.assign(new Error('simulated interrupted write'), { code: 'EIO' });
    }
    write(target, data, ...args);
  });
  assert.throws(() => importMcpJson(input, contentId, ['imported'], profile),
    error => /重启 Lab 后将尝试恢复/.test(error.message) && error.cause.code === 'EIO');
  const next = fs.readFileSync(path.join(staging, 'next.json'), 'utf8');
  assert.equal(fs.readFileSync(file, 'utf8'), next.slice(0, 22));
  const warnings = [];
  const log = { warn: message => warnings.push(message) };

  assert.equal(prepareMcpSync({ userData: profile, originalGeminiDir: path.join(root, 'original'), log }).active, 'separate');
  assert.equal(fs.readFileSync(file, 'utf8'), next);
  const archive = fs.readdirSync(directory).find(name => name.startsWith('.agy-lab-mcp-import.recovery-'));
  assert.equal(fs.readFileSync(path.join(directory, archive, 'previous.json'), 'utf8'), previous);
  assert.equal(warnings.length, 1);
});

test('startup retains the editor file when it has replaced an incomplete fallback copy', t => {
  const { file, profile, directory, root } = fixture(t);
  const staging = path.join(directory, '.agy-lab-mcp-import');
  const previous = wrap({ existing: { command: 'fixture' } });
  const next = wrap({ imported: { command: 'import' } });
  const editor = wrap({ saved: { command: 'editor' } });
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, 'previous.json'), previous);
  fs.writeFileSync(path.join(staging, 'next.json'), next);
  fs.writeFileSync(file, next.slice(0, 12));
  const { dev, ino } = fs.statSync(file, { bigint: true });
  fs.writeFileSync(path.join(staging, 'copy-claim'), `next:${dev}:${ino}\n`);
  const edited = path.join(directory, 'editor.tmp');
  fs.writeFileSync(edited, editor);
  fs.renameSync(edited, file);

  const log = { warn() {} };
  assert.equal(prepareMcpSync({ userData: profile, originalGeminiDir: path.join(root, 'original'), log }).active, 'separate');
  assert.equal(fs.readFileSync(file, 'utf8'), editor);
  const archive = fs.readdirSync(directory).find(name => name.startsWith('.agy-lab-mcp-import.recovery-'));
  assert.equal(fs.readFileSync(path.join(directory, archive, 'previous.json'), 'utf8'), previous);
});

test('imports cleanly when Lab has a 0-byte native config file and accepts JSONC input', t => {
  const { file, profile, directory } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(file, '');
  const jsonc = '\uFEFF{\n  // comment\n  "mcpServers": {\n    "sample": { "command": "npx", "args": ["pkg",], /* keep */ },\n  },\n}\n';
  const preview = inspectMcpJson(jsonc, profile);
  assert.deepEqual(preview.servers, [
    { name: 'sample', transport: 'npx', existsInLab: false, defaultSelected: true },
  ]);
  assert.deepEqual(importMcpJson(jsonc, preview.contentId, ['sample'], profile), { imported: ['sample'] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    mcpServers: { sample: { command: 'npx', args: ['pkg'] } },
  });
});

test('inserts into the current Lab JSONC map without rewriting comments or other options', t => {
  const { file, profile, directory } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  const prefix = '\uFEFF{\r\n  "extra": {"mcpServers": {"nested": {}}},\r\n  "mcp\\u0053ervers": {';
  const suffix = '\r\n    // Existing service note\r\n    "old" : {"command":"keep"},\r\n  },\r\n}\r\n';
  fs.writeFileSync(file, prefix + suffix);
  for (const name of ['first', 'second']) {
    const input = wrap({ [name]: { command: 'npx' } });
    const { contentId } = inspectMcpJson(input, profile);
    importMcpJson(input, contentId, [name], profile);
  }
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(after.startsWith(prefix));
  assert.ok(after.endsWith(suffix));
  assert.equal(inspectMcpJson(wrap({ first: { command: 'test' }, second: { command: 'test' }, old: { command: 'test' } }), profile)
    .servers.every(server => server.existsInLab), true);
});

for (const [label, before, unchanged] of [
  ['comment-only', '// no services yet', '// no services yet\n{'],
  ['blank with a comment', '\u3000// keep\u3000note', '// keep\u3000note\n{'],
  ['missing server map', '{\n  "extra": "retain this value",\n}', '\n  "extra": "retain this value",\n}'],
  ['null server map', '{"mcpServers": /* empty */ null, "extra": "retain this value",}', '}, "extra": "retain this value",}'],
]) {
  test('preserves the surrounding Lab configuration when its server map is ' + label, t => {
    const { file, profile, directory } = fixture(t);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file, before);
    const input = wrap({ imported: { command: 'npx' } });
    const { contentId } = inspectMcpJson(input, profile);
    importMcpJson(input, contentId, ['imported'], profile);
    assert.ok(fs.readFileSync(file, 'utf8').includes(unchanged));
    assert.equal(inspectMcpJson(input, profile).servers[0].existsInLab, true);
  });
}

test('opening the local config folder creates no MCP configuration', t => {
  const { directory, file, profile } = fixture(t);
  assert.equal(ensureMcpConfigDir(profile), directory);
  assert.equal(fs.statSync(directory).isDirectory(), true);
  assert.equal(fs.existsSync(file), false);
});

for (const location of ['', 'gemini', 'gemini/config', 'gemini/config/mcp_config.json']) {
  test(`preview, import and folder opening reject a link at ${location || 'the Lab profile'}`,
    { skip: process.platform === 'win32' }, t => {
      const { root, profile } = fixture(t);
      const text = wrap({ sample: { command: 'tool' } });
      const { contentId } = inspectMcpJson(text, profile);
      const external = path.join(root, 'external');
      fs.mkdirSync(external);
      const isFile = location.endsWith('.json');
      const target = isFile ? path.join(external, 'fixture.json') : external;
      if (isFile) fs.writeFileSync(target, wrap({}));
      const link = path.join(profile, location);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(target, link);

      assert.throws(() => inspectMcpJson(text, profile), /包含链接/);
      assert.throws(() => importMcpJson(text, contentId, ['sample'], profile), /包含链接/);
      assert.throws(() => ensureMcpConfigDir(profile), /包含链接/);
      assert.deepEqual(fs.readdirSync(external), isFile ? ['fixture.json'] : []);
      if (isFile) assert.equal(fs.readFileSync(target, 'utf8'), wrap({}));
    });
}
