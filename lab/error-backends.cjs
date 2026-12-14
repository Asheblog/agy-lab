'use strict';

const { followSummaries } = require('./error-collector.cjs');

const LANGUAGE_SERVICE = { typeName: 'exa.language_server_pb.LanguageServerService' };
const READ_LIMIT_BYTES = 32 * 1024 * 1024;
const STEP_TIMEOUT_MS = 10000;
const active = new Map();
const observers = new Set();
let localPort = 0;
let localToken;
let localOrigin;

function createClient(baseUrl, csrfToken, httpClient) {
  const { fromJson, toJson } = require('@bufbuild/protobuf');
  const { StructSchema } = require('@bufbuild/protobuf/wkt');
  const { createTransport } = require('@connectrpc/connect/protocol-connect');
  const { compressionGzip } = require('@connectrpc/connect-node');
  // The desktop bundles Connect, but the trajectory schema lives in the renderer.
  // Struct round-trips arbitrary ProtoJSON using the real method name and transport.
  const method = (name, methodKind) => ({
    name, methodKind, parent: LANGUAGE_SERVICE, input: StructSchema, output: StructSchema,
  });
  const summaries = method('JetboxSubscribeToSummaries', 'server_streaming');
  const steps = method('GetCascadeTrajectorySteps', 'unary');
  const generators = method('GetCascadeTrajectoryGeneratorMetadata', 'unary');
  const transport = createTransport({
    baseUrl, httpClient, useBinaryFormat: false,
    readMaxBytes: READ_LIMIT_BYTES, writeMaxBytes: 4096, acceptCompression: [compressionGzip],
  });
  const header = { 'x-codeium-csrf-token': csrfToken };
  return {
    async *subscribeSummaries({ signal }) {
      async function* request() { yield fromJson(StructSchema, {}); }
      const response = await transport.stream(summaries, signal, undefined, new Headers(header), request());
      for await (const summary of response.message) yield toJson(StructSchema, summary);
    },
    async getTrajectorySteps({ cascadeId, stepOffset, signal, disableRehydration }) {
      const request = fromJson(StructSchema, {
        cascadeId, stepOffset, trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI',
        ...(disableRehydration && { disableRehydration: true }),
      });
      const response = await transport.unary(steps, signal, STEP_TIMEOUT_MS, new Headers(header), request);
      return toJson(StructSchema, response.message);
    },
    async getGeneratorMetadata({ cascadeId, generatorMetadataOffset, signal }) {
      const request = fromJson(StructSchema, { cascadeId, generatorMetadataOffset, includeMessages: false });
      const response = await transport.unary(generators, signal, STEP_TIMEOUT_MS, new Headers(header), request);
      return toJson(StructSchema, response.message);
    },
  };
}

function createBackend(createConnection, dispose) {
  let client;
  const getClient = () => (client ??= createConnection());
  return {
    dispose,
    subscribeSummaries: options => getClient().subscribeSummaries(options),
    getTrajectorySteps: options => getClient().getTrajectorySteps(options),
    getGeneratorMetadata: options => getClient().getGeneratorMetadata(options),
  };
}

// One native SSH subscription feeds both collectors. A late listener needs a
// fresh snapshot, so restart the stream instead of retaining private summaries.
function shareSummaries(subscribeSummaries) {
  const listeners = new Set();
  let current;
  let received = false;
  function handleBatch(batch) {
    received = true;
    for (const listener of listeners) {
      try { listener.handleBatch(batch); }
      catch { listener.onError({ stage: 'summaries', code: 'INVALID_BATCH' }); }
    }
  }
  function onError(error) {
    for (const listener of listeners) listener.onError(error);
  }
  return listener => new Promise(resolve => {
    listeners.add(listener);
    listener.signal.addEventListener('abort', () => {
      listeners.delete(listener);
      if (!listeners.size) current.abort();
      resolve();
    }, { once: true });
    if (current && !current.signal.aborted && !received) return;
    current?.abort();
    current = new AbortController();
    received = false;
    void followSummaries({ subscribeSummaries, signal: current.signal, handleBatch, onError });
  });
}

function publish(id, backend) {
  const previous = active.get(id);
  previous?.dispose();
  if (backend) active.set(id, backend);
  else active.delete(id);
  for (const observer of observers) observer(id, backend);
}

function watchErrorBackends(start) {
  const running = new Map();
  const observer = (id, backend) => {
    const stop = running.get(id);
    running.delete(id);
    try {
      stop?.();
      if (backend) {
        const { subscribeSummaries, getTrajectorySteps, getGeneratorMetadata, follow } = backend;
        const stopBackend = start({ id, subscribeSummaries, getTrajectorySteps, getGeneratorMetadata, follow });
        if (stopBackend) running.set(id, stopBackend);
      }
    } catch (error) {
      // This observer runs inside the host's language-server and SSH lifecycle hooks.
      console.warn('[agy-lab] 无法初始化语言服务记录：', error.name);
    }
  };
  observers.add(observer);
  for (const [id, backend] of active) observer(id, backend);
  return () => {
    observers.delete(observer);
    for (const stop of running.values()) stop();
    running.clear();
  };
}

// AuthBootstrap owns the active endpoint and receives every local/WSL start and exit.
function setLocalErrorBackend(port, csrfToken, origin = 'https://127.0.0.1') {
  const token = port ? csrfToken : undefined;
  if (localPort === port && localToken === token && localOrigin === origin) return;
  localPort = port;
  localToken = token;
  localOrigin = origin;
  if (!token) {
    publish('local', undefined);
    return;
  }
  let manager;
  let agent;
  const backend = createBackend(() => {
    const { Http2SessionManager, createNodeHttpClient } = require('@connectrpc/connect-node');
    const baseUrl = `${origin}:${port}`;
    if (origin === 'http://127.0.0.1') {
      const { Agent } = require('node:http');
      agent = new Agent({ keepAlive: true });
      return createClient(baseUrl, token, createNodeHttpClient({ httpVersion: '1.1', nodeOptions: { agent } }));
    }
    const { createPinnedConnection } = require('../actuator/nodeTransport');
    const { PINNED_LS_CERTS_PEM } = require('../actuator/pinnedLsCert');
    const host = '127.0.0.1';
    manager = new Http2SessionManager(baseUrl, { pingIntervalMs: 15000, pingTimeoutMs: 10000 }, {
      createConnection: () => createPinnedConnection({ host, port, pinnedCertsPem: PINNED_LS_CERTS_PEM }),
    });
    return createClient(baseUrl, token, createNodeHttpClient({ httpVersion: '2', sessionProvider: () => manager }));
  }, () => {
    agent?.destroy();
    manager?.abort(new Error('Language service changed'));
  });
  publish('local', backend);
}

// Electron fetch uses the live native SSH SOCKS session, including its no-direct-fallback rule.
async function remoteRequest(fetchRemote, request) {
  const { universalClientResponseFromFetch } = require('@connectrpc/connect/protocol');
  const chunks = [];
  for await (const chunk of request.body) chunks.push(chunk);
  const response = await fetchRemote(request.url, {
    method: request.method, headers: request.header, signal: request.signal,
    body: Buffer.concat(chunks), credentials: 'omit', redirect: 'manual',
  });
  const result = universalClientResponseFromFetch(response);
  if (result.header.has('content-encoding')) {
    // Fetch decodes HTTP compression itself, leaving Connect envelope compression intact.
    result.header = new Headers(result.header);
    result.header.delete('content-encoding');
    result.header.delete('content-length');
  }
  return result;
}

function setSshErrorBackend(hostId, connection, discovery) {
  const { httpPort, csrfToken } = discovery;
  const { closedSignal, transport } = connection;
  if (!httpPort || !csrfToken || closedSignal.aborted || !transport) return;
  const id = `ssh:${hostId}`;
  const close = () => {
    if (active.get(id) === backend) publish(id, undefined);
  };
  const backend = createBackend(() => createClient(`http://127.0.0.1:${httpPort}`, csrfToken,
    request => remoteRequest(transport.fetch, request)), () => closedSignal.removeEventListener('abort', close));
  backend.follow = shareSummaries(backend.subscribeSummaries);
  closedSignal.addEventListener('abort', close, { once: true });
  publish(id, backend);
}

module.exports = { watchErrorBackends, setLocalErrorBackend, setSshErrorBackend };
