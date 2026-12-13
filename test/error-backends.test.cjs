'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const { test } = require('node:test');

test('local error backends select the native transport and release it when replaced', async () => {
  const backendFile = require.resolve('../lab/error-backends.cjs');
  const originalLoad = Module._load;
  const agents = [];
  const managers = [];
  const clients = [];
  const transports = [];
  const calls = [];
  let streamClosed = 0;
  let failStream = false;
  class Agent {
    constructor(options) { this.options = options; this.destroyed = 0; agents.push(this); }
    destroy() { this.destroyed++; }
  }
  class Http2SessionManager {
    constructor(...args) { this.args = args; this.aborted = []; managers.push(this); }
    abort(error) { this.aborted.push(error); }
  }
  const modules = {
    'node:http': { Agent },
    '@bufbuild/protobuf': { fromJson: (_schema, value) => value, toJson: (_schema, value) => value },
    '@bufbuild/protobuf/wkt': { StructSchema: {} },
    '@connectrpc/connect-node': {
      Http2SessionManager,
      compressionGzip: {},
      createNodeHttpClient(options) { clients.push(options); return options; },
    },
    '@connectrpc/connect/protocol-connect': {
      createTransport(options) {
        transports.push(options);
        return {
          async stream(method, signal, _timeout, header, request) {
            const messages = [];
            for await (const item of request) messages.push(item);
            calls.push({ kind: 'stream', method, signal, header, messages });
            if (failStream) throw new Error('synthetic stream failure');
            return { message: (async function* () {
              try { yield { updates: { fixture: { status: 'idle' } } }; }
              finally { streamClosed++; }
            })() };
          },
          async unary(method, signal, timeout, header, request) {
            calls.push({ kind: 'unary', method, signal, timeout, header, request });
            return { message: { steps: [{ error: { shortError: 'fixture' } }] } };
          },
        };
      },
    },
    '../actuator/nodeTransport': { createPinnedConnection: options => options },
    '../actuator/pinnedLsCert': { PINNED_LS_CERTS_PEM: 'fixture-cert' },
  };
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === backendFile && Object.hasOwn(modules, request)) return modules[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[backendFile];
  const { watchErrorBackends, setLocalErrorBackend } = require(backendFile);
  const backends = [];
  let stops = 0;
  let stopWatching;
  try {
    stopWatching = watchErrorBackends(backend => {
      backends.push(backend);
      return () => { stops++; };
    });
    setLocalErrorBackend(31001, 'fixture-token', 'http://127.0.0.1');
    const signal = new AbortController().signal;
    const iterator = backends[0].subscribeSummaries({ signal });
    assert.deepEqual((await iterator.next()).value, { updates: { fixture: { status: 'idle' } } });
    await iterator.return();
    assert.equal(streamClosed, 1);
    assert.deepEqual(await backends[0].getTrajectorySteps({ cascadeId: 'fixture', stepOffset: 4, signal }),
      { steps: [{ error: { shortError: 'fixture' } }] });
    assert.equal(agents.length, 1);
    assert.deepEqual(agents[0].options, { keepAlive: true });
    assert.equal(clients[0].httpVersion, '1.1');
    assert.equal(clients[0].nodeOptions.agent, agents[0]);
    assert.equal(transports[0].baseUrl, 'http://127.0.0.1:31001');
    assert.deepEqual(calls.map(call => call.method.name), ['JetboxSubscribeToSummaries', 'GetCascadeTrajectorySteps']);
    assert.deepEqual(calls[0].messages, [{}]);
    assert.equal(calls[0].header.get('x-codeium-csrf-token'), 'fixture-token');
    assert.deepEqual(calls[1].request, { cascadeId: 'fixture', stepOffset: 4,
      trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI' });
    assert.equal(calls[1].timeout, 10000);
    failStream = true;
    await assert.rejects(backends[0].subscribeSummaries({ signal }).next(), /synthetic stream failure/);
    failStream = false;

    setLocalErrorBackend(31001, 'fixture-token', 'http://127.0.0.1');
    assert.equal(backends.length, 1);
    assert.equal(agents[0].destroyed, 0);
    setLocalErrorBackend(31002, 'fixture-token', 'http://127.0.0.1');
    assert.equal(agents[0].destroyed, 1);
    await backends[1].getTrajectorySteps({ cascadeId: 'fixture', stepOffset: 0, signal });
    setLocalErrorBackend(31002, 'fixture-token', 'https://127.0.0.1');
    assert.equal(agents[1].destroyed, 1);
    await backends[2].getTrajectorySteps({ cascadeId: 'fixture', stepOffset: 0, signal });
    assert.equal(clients[2].httpVersion, '2');
    assert.equal(clients[2].sessionProvider(), managers[0]);
    assert.equal(managers[0].args[0], 'https://127.0.0.1:31002');
    assert.deepEqual(managers[0].args[2].createConnection(),
      { host: '127.0.0.1', port: 31002, pinnedCertsPem: 'fixture-cert' });
    setLocalErrorBackend(31002, 'other-fixture-token', 'https://127.0.0.1');
    assert.equal(managers[0].aborted.length, 1);
    await backends[3].getTrajectorySteps({ cascadeId: 'fixture', stepOffset: 0, signal });
    stopWatching();
    stopWatching = undefined;
    assert.equal(stops, 4);
    setLocalErrorBackend(0);
    assert.equal(managers[1].aborted.length, 1);

    const warn = console.warn;
    let warnings = 0;
    try {
      console.warn = () => { warnings++; };
      const stopFailing = watchErrorBackends(() => { throw new Error('synthetic observer failure'); });
      setLocalErrorBackend(31003, 'fixture-token', 'http://127.0.0.1');
      stopFailing();
      setLocalErrorBackend(0);
      assert.equal(warnings, 1);
    } finally {
      console.warn = warn;
    }
  } finally {
    stopWatching?.();
    setLocalErrorBackend(0);
    Module._load = originalLoad;
    delete require.cache[backendFile];
  }
});
