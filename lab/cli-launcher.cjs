#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { format } = require('node:util');

const { configDirectory, initializeCliConfig, openCliConnections } = require('./cli-config.cjs');
const { createCliChatgpt, runChatgptCommand } = require('./cli-chatgpt.cjs');
const { runCliErrors } = require('./cli-errors.cjs');
const { runCliRequests } = require('./cli-requests.cjs');
const { createModelCatalog, runDiscoverCommand, runSpeedCommand } = require('./cli-models.cjs');
const { startCliCloudProxy, startCliRuntime } = require('./cli-runtime.cjs');
const { cachedUpdateNotice, runCliUpdate, triggerBackgroundCheck } = require('./cli-update.cjs');
const { MODEL_PREFIX, variantsFor } = require('./native-models.cjs');
const { subscriptionSpeed } = require('./subscription-speed.cjs');
const HELP = `agy-lab init                    创建模型配置并显示文件路径
agy-lab models [--refresh]      列出模型 ID；--refresh 从服务商更新推理档位和上下文
agy-lab discover <ID|chatgpt>   列出服务商提供的模型，加 --add <模型>... 写入配置
agy-lab chatgpt [list|quota|login|use|logout]  管理 ChatGPT 订阅账号与额度
agy-lab fast <模型 ID> [on|off|test]  查看或切换 Fast（ChatGPT 订阅 / GPT API）；test 可能产生 API 费用或消耗订阅额度
agy-lab ultra-fast <模型 ID> [on|off|test]  查看或切换 Ultra Fast（仅 ChatGPT 订阅）；test 消耗订阅额度
agy-lab mode [google|local]     查看或切换登录方式
agy-lab errors [会话ID|--all|--list] [--output 文件]  导出会话错误，默认最近出错的会话
agy-lab requests [运行ID|--all|--list] [--output 文件]  导出 local / google 请求清单，默认最近更新的一次
agy-lab update [--check] [--source 文件]  检查或原地更新 AGY Lab CLI
agy-lab --remote-control        在 Google 模式下用浏览器接管当前交互会话
`;
// The CLI's own default (main.main); enterprise accounts would need cloudcode-pa instead.
const CLOUD_CODE_UPSTREAM = 'https://daily-cloudcode-pa.googleapis.com';
// Variables that select another sign-in, endpoint, or shared server in the official CLI.
const AUTH_OVERRIDES = ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH',
  'AGY_LLM_GATEWAY_URL', 'AGY_CLI_CDE_AUTH_ACTION', 'CLOUD_CODE_URL', 'USE_AICODE', 'AICODE_ENDPOINT_URL',
  'AGY_USE_BAIC_FETCH_CONFIG', 'AGY_USE_BAIC_FETCH_DEFAULT_CONFIG', 'AGY_CDE_ENTERPRISE_AUTH',
  'AGY_CDE_SEAMLESS_AUTH', 'AGY_ACP_ENABLE_GATEWAY_AUTH', 'AGY_ENABLE_SHARED_SERVER', 'AGY_ENABLE_HUB', 'AGY_UNIFIED_LOGIN'];
const MODE_FILE = 'mode.json';
const MODE_HINT = 'agy-lab mode google   使用 Google 登录，Google 模型与 Lab 模型同在一个会话\n' +
  'agy-lab mode local    只使用 Lab 模型，不需要 Google 登录（默认）';
const MODEL_HINT = '运行 agy-lab models 查看可用模型，再用 agy-lab --model <ID> 选择。';
const ROLE_LIMIT = '本地模式不支持原生 Orchestrator。运行 agy-lab mode google 改用 Google 登录模式。';
const VALUE_FLAGS = new Set(['add-dir', 'agent', 'conversation', 'r', 'resume', 'effort', 'i', 'input-format',
  'json-schema', 'log-file', 'mode', 'model', 'output-format', 'p', 'print', 'print-timeout',
  'project', 'prompt', 'prompt-interactive']);

function sessionOptions(args) {
  let model;
  let command;
  let remoteControl = false;
  let print = false;
  const forwarded = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      command ??= args[i + 1];
      forwarded.push(...args.slice(i));
      break;
    }
    forwarded.push(arg);
    const flag = /^--?([^=]+)(?:=([\s\S]*))?$/.exec(arg);
    if (!flag) {
      command ??= arg;
      continue;
    }
    const [, name, inline] = flag;
    if (['settings', 'gemini_dir', 'app_data_dir', 'remote-agent'].includes(name)) {
      throw new Error('agy-lab 管理本机专用配置，不能指定 ' + arg.split('=')[0] + '。');
    }
    if (name === 'remote-control') {
      // Leave flag parsing to agy; explicit false values do not request a remote session.
      remoteControl = !['0', 'f', 'F', 'false', 'False', 'FALSE'].includes(inline);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) continue;
    const value = inline ?? args[++i];
    if (name === 'model') {
      if (!value || model !== undefined) throw new Error(MODEL_HINT);
      model = value;
      forwarded.pop();
    } else if (inline === undefined && value !== undefined) {
      forwarded.push(value);
    }
    if (['p', 'print', 'prompt', 'input-format'].includes(name)) print = true;
  }
  return { model, print, forwarded, command, remoteControl };
}

function selectModel(models, requested, profile, headless) {
  const file = path.join(profile, 'settings.json');
  const saved = requested === undefined && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).model : undefined;
  const choice = requested ?? saved;
  if (typeof choice === 'string' && choice) {
    const modelId = choice.startsWith(MODEL_PREFIX) ? choice : MODEL_PREFIX + choice;
    const matches = models.filter(({ id, label }) => id === modelId || label === choice);
    if (matches.length === 1) return matches[0].id;
    if (requested !== undefined) {
      if (/orchestrator/i.test(requested)) throw new Error(ROLE_LIMIT);
      throw new Error('模型不可用或名称不唯一。' + MODEL_HINT);
    }
    const standardId = modelId.replace(/^(agy-ext-[a-z0-9]+)-([a-z]+)(?=-|$)/,
      (id, group, speed) => subscriptionSpeed(speed) ? group : id);
    if (standardId !== modelId && models.some(({ id, serviceTier }) => id === standardId && !serviceTier)) return standardId;
  }
  // Offering a faster copy must not make a formerly unambiguous headless command prompt for a model.
  const standard = models.filter(model => !model.serviceTier);
  if (standard.length === 1) return standard[0].id;
  if (headless) throw new Error(MODEL_HINT);
  const { id, label } = models[0];
  process.stderr.write(`当前模型：${label}。在官方终端中输入 /model 可切换 Lab 模型。\n`);
  return id;
}

function modelSettings(models, port) {
  const customModels = Object.create(null);
  for (const { id, label, contextTokens } of models) {
    customModels[id] = {
      modelName: `gemini-api://127.0.0.1:${port}/models/${id}`, label, maxTokens: contextTokens,
    };
  }
  return { modelProvider: 'gemini', customModelsConfig: { customModels } };
}

// The official CLI draws its interface on this terminal. Messages from the local services wait
// until it exits; repeated ones are kept once.
function holdDiagnostics() {
  const { error: print } = console;
  const held = new Set();
  console.error = (...values) => held.add(format(...values));
  return () => {
    console.error = print;
    for (const message of held) print(message);
  };
}

function launch(binary, args, env) {
  const releaseDiagnostics = holdDiagnostics();
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: 'inherit', env });
    // The child shares the terminal foreground group and gets interactive Ctrl+C itself.
    const interrupt = () => {};
    // Waiting for the child lets the session directory and local services be cleaned up.
    const terminate = signal => child.kill(signal);
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    process.on('SIGHUP', terminate);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      process.off('SIGHUP', terminate);
      resolve(code ?? (signal === 'SIGINT' ? 130 : 1));
    });
  }).finally(releaseDiagnostics);
}

function readInstall(directory) {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, 'install.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function readMode(data) {
  try {
    return JSON.parse(fs.readFileSync(path.join(data, MODE_FILE), 'utf8')).mode === 'google' ? 'google' : 'local';
  } catch (error) {
    if (error.code === 'ENOENT') return 'local';
    throw error;
  }
}

function setMode(data, args, googleLogin) {
  if (!args.length) {
    console.log(`当前：${readMode(data)}\n${MODE_HINT}`);
    return;
  }
  if (args.length !== 1 || !['google', 'local'].includes(args[0])) throw new Error(MODE_HINT);
  if (args[0] === 'google' && !googleLogin) {
    throw new Error('此构建不支持 Google 登录。请用官方 agy 1.5.16、1.5.25、1.5.26 或 1.5.27 的 macOS Apple Silicon、Windows x64 / ARM64、Linux x64（glibc）或 Linux ARM64（glibc / musl）版本重新构建。');
  }
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(data, MODE_FILE), JSON.stringify({ mode: args[0] }) + '\n', { mode: 0o600 });
  console.log(`已切换为 ${args[0]}。`);
}

// Lab connection IDs are accepted as model names; anything else goes to the official CLI as is.
function googleModel(models, requested) {
  const match = models.find(({ id }) => id === requested || id === 'agy-ext-' + requested);
  return match ? match.id : requested;
}

async function launchGoogle({ binary, profile, env, data, connections, options }) {
  const models = connections.listConnections().flatMap(variantsFor);
  const proxy = await startCliCloudProxy(connections, data, CLOUD_CODE_UPSTREAM);
  try {
    // The main token goes to a file in the Lab profile instead of the shared keychain entry.
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
    env.CLOUD_CODE_URL = proxy.url;
    const model = options.model === undefined ? [] : ['--model', googleModel(models, options.model)];
    return await launch(binary, [...profile, ...model, ...options.forwarded], env);
  } finally {
    await proxy.close();
  }
}

async function main(args, directory = __dirname) {
  const binary = path.join(directory, 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
  const data = configDirectory();
  const root = path.join(data, 'gemini');
  const profile = ['--gemini_dir', root, '--app_data_dir', 'agy-lab-cli'];
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  const installInfo = readInstall(directory);
  const { googleLogin = false, version } = installInfo;
  if (args[0] === 'update') {
    return await runCliUpdate(args.slice(1), { directory, dataDir: data, installInfo });
  }
  if (args[0] === 'requests') {
    await runCliRequests(args.slice(1), data);
    return 0;
  }
  if (args[0] === 'errors') {
    runCliErrors(args.slice(1), data, version);
    return 0;
  }
  if (args.length === 1 && args[0] === 'init') {
    console.log(initializeCliConfig(data));
    return 0;
  }
  if (args.length === 1 && ['--version', '--help', '-h'].includes(args[0])) {
    if (args[0] !== '--version') console.log(HELP);
    return launch(binary, [...profile, ...args], env);
  }
  // The keychain is touched only when a ChatGPT command or connection needs it.
  let chatgpt;
  const account = () => (chatgpt ??= createCliChatgpt(data));
  if (args[0] === 'mode') {
    setMode(data, args.slice(1), googleLogin);
    return 0;
  }
  if (args[0] === 'chatgpt') {
    await runChatgptCommand(args.slice(1), account());
    return 0;
  }
  const connections = openCliConnections(data, process.env, {
    chatgptToken: signal => account().getAccessToken(signal),
    chatgptCredentials: signal => account().getActiveCredentials(signal),
  });
  if (args[0] === 'discover') {
    await runDiscoverCommand(args.slice(1), createModelCatalog(data, connections));
    return 0;
  }
  if (await runSpeedCommand(args, data, connections)) return 0;
  if (args.length === 2 && args[0] === 'models' && args[1] === '--refresh') {
    const problems = await createModelCatalog(data, connections).refresh();
    for (const problem of problems) process.stderr.write(problem + '\n');
    return problems.length ? 1 : 0;
  }
  const options = sessionOptions(args);
  if (options.command === 'remote-control') {
    throw new Error('Lab 仅支持当前会话远控。请用 agy-lab --remote-control 启动交互会话。');
  }
  if (options.command === 'update') {
    throw new Error('请直接运行 agy-lab update 来更新 AGY Lab CLI。');
  }
  if (options.command === 'install') {
    throw new Error('agy-lab 管理本机专用配置。安装 CLI 请使用独立安装脚本。');
  }
  const maybeCheckUpdate = () => {
    if (options.print || !process.stderr.isTTY) return null;
    const notice = cachedUpdateNotice(data, installInfo);
    if (notice) process.stderr.write(notice + '\n');
    return triggerBackgroundCheck({ dataDir: data });
  };
  const googleMode = readMode(data) === 'google';
  if (!googleMode && ['login', 'logout'].includes(options.command)) {
    throw new Error('Google 登录和退出仅适用于 Google 模式。请先运行 agy-lab mode google。');
  }
  if (options.remoteControl && !googleMode) {
    throw new Error('当前会话远控需要 Google 登录。请先运行 agy-lab mode google。');
  }
  if (options.remoteControl && options.print) {
    throw new Error('当前会话远控需要交互终端，请使用 agy-lab --remote-control。');
  }
  const capabilities = new Set([...connections.credentialEnvNames(), ...AUTH_OVERRIDES].map(name =>
    process.platform === 'win32' ? name.toUpperCase() : name));
  for (const name of Object.keys(env)) {
    if (capabilities.has(process.platform === 'win32' ? name.toUpperCase() : name)) delete env[name];
  }
  const noProxy = [env.NO_PROXY, env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  env.NO_PROXY = env.no_proxy = noProxy;
  if (googleMode && !(args.length === 1 && args[0] === 'models')) {
    if (!googleLogin) throw new Error('此构建不支持 Google 登录。运行 agy-lab mode local 切回本地模式。');
    const bgUpdateCheck = maybeCheckUpdate();
    try {
      return await launchGoogle({ binary, profile, env, data, connections, options });
    } finally {
      bgUpdateCheck?.abort();
    }
  }
  const models = connections.listConnections().flatMap(variantsFor);
  if (!models.length) throw new Error('请运行 agy-lab init，并在 connections.json 中添加模型。');
  if (args.length === 1 && args[0] === 'models') {
    for (const { id, label } of models) console.log(`${id}\t${label}`);
    return 0;
  }
  const selected = selectModel(models, options.model, path.join(root, 'agy-lab-cli'), options.print);
  const runtime = await startCliRuntime(connections, data);
  const bgUpdateCheck = maybeCheckUpdate();
  let temporary;
  try {
    env.GEMINI_API_KEY = runtime.key;
    env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${runtime.port}`;
    // A catalogue with many reasoning levels can exceed the Windows command-line limit.
    temporary = fs.mkdtempSync(path.join(data, 'session-'));
    const config = path.join(temporary, 'settings.json');
    fs.writeFileSync(config, JSON.stringify(modelSettings(models, runtime.port)), { mode: 0o600 });
    return await launch(binary, [...profile, '--settings', config, '--model', selected, ...options.forwarded], env);
  } finally {
    try {
      await runtime.close();
    } finally {
      bgUpdateCheck?.abort();
      if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
}

if (require.main === module) main(process.argv.slice(2)).then(
  code => { process.exitCode = code; },
  error => { console.error(error.message); process.exitCode = 1; },
);

module.exports = { main };
