'use strict';

// In-process Electron transport for Agy Powertools. Connects directly to default-session
// Hub WebContents via preload IPC + executeJavaScript, without opening a CDP port or
// attaching webContents.debugger. Built-in browser tabs live in separate partitions and
// are never touched.

const HOST_CHANNEL = 'agy-lab:powertools-host';
const PASTE_CHANNEL = 'agy-lab:powertools-paste-host';
const HOST_BINDING = '__agyPowertoolsHost';
const PASTE_BINDING = '__agyPowertoolsPasteHost';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const SWARM_FRAME_RE = /^plugin:\/\/swarm--swarm_board-/i;

function loopbackHttpsOrigin(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || !LOOPBACK_HOSTS.has(parsed.hostname)) return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function isEligibleContents(contents, defaultSession) {
  if (!contents || contents.isDestroyed?.()) return false;
  if (contents.session !== defaultSession) return false;
  if (contents.getType?.() === 'webview') return false;
  return Boolean(loopbackHttpsOrigin(contents.getURL?.() || ''));
}

function createCloseHandle(onClose) {
  const listeners = new Set();
  let closed = false;
  return {
    get readyState() { return closed ? 3 : 1; },
    addEventListener(type, fn) {
      if (type !== 'close' || typeof fn !== 'function') return;
      if (closed) { fn(); return; }
      listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'close') listeners.delete(fn);
    },
    close() {
      if (closed) return;
      closed = true;
      try { onClose?.(); } catch { /* best-effort cleanup */ }
      for (const fn of [...listeners]) {
        try { fn(); } catch { /* listener error */ }
      }
      listeners.clear();
    },
  };
}

function evaluateOnTarget(execFn, params = {}) {
  const expr = String(params.expression ?? '');
  const script = params.returnByValue
    ? expr
    : (params.awaitPromise ? `Promise.resolve(${expr}).then(() => undefined)` : `${expr}\n;void 0;`);
  return Promise.resolve(execFn(script)).then(
    value => (params.returnByValue ? { result: { value } } : { result: { type: 'undefined' } }),
    error => {
      const message = error?.message || String(error || 'Evaluation failed');
      return { exceptionDetails: { text: message, exception: { description: message } } };
    },
  );
}

function createElectronBridge({ app, session, ipcMain, onTargetActivity }) {
  // Resolve defaultSession lazily: Electron throws if accessed before app 'ready'.
  const getDefaultSession = () => session.defaultSession;
  const tracked = new Map(); // webContents.id -> WebContents
  const activeClients = new Map(); // webContents.id -> connection record
  let disposed = false;

  const notifyActivity = () => {
    if (!disposed) onTargetActivity?.();
  };

  function watchContents(contents) {
    const defaultSession = getDefaultSession();
    if (disposed || !contents || contents.session !== defaultSession) return;
    if (contents.getType?.() === 'webview') return;
    const id = contents.id;
    tracked.set(id, contents);
    const onDomReady = () => {
      if (isEligibleContents(contents, getDefaultSession())) notifyActivity();
    };
    const onDestroyed = () => {
      tracked.delete(id);
      contents.removeListener?.('dom-ready', onDomReady);
      contents.removeListener?.('did-finish-load', onDomReady);
      activeClients.get(id)?.close();
    };
    contents.on('dom-ready', onDomReady);
    contents.on('did-finish-load', onDomReady);
    contents.once('destroyed', onDestroyed);
    if (isEligibleContents(contents, defaultSession)) notifyActivity();
  }

  const onWebContentsCreated = (_event, contents) => watchContents(contents);
  app.on('web-contents-created', onWebContentsCreated);

  function handleBindingIpc(bindingName) {
    return (event, payload) => {
      if (disposed || typeof payload !== 'string') return;
      const sender = event.sender;
      if (!sender || sender.session !== getDefaultSession()) return;
      const record = activeClients.get(sender.id);
      if (!record || !record.bindings.has(bindingName)) return;
      if (sender.mainFrame && event.senderFrame && event.senderFrame !== sender.mainFrame) return;
      const frameOrigin = loopbackHttpsOrigin(event.senderFrame?.url || sender.getURL?.() || '');
      if (!frameOrigin || frameOrigin !== record.origin) return;
      record.emit({
        method: 'Runtime.bindingCalled',
        params: { name: bindingName, payload, executionContextId: record.contextId },
      });
    };
  }

  const onHostIpc = handleBindingIpc(HOST_BINDING);
  const onPasteIpc = handleBindingIpc(PASTE_BINDING);
  ipcMain.on(HOST_CHANNEL, onHostIpc);
  ipcMain.on(PASTE_CHANNEL, onPasteIpc);

  function listTargets() {
    if (disposed) return [];
    const defaultSession = getDefaultSession();
    const targets = [];
    for (const [id, contents] of [...tracked]) {
      if (contents.isDestroyed?.()) {
        tracked.delete(id);
        continue;
      }
      if (!isEligibleContents(contents, defaultSession)) continue;
      const url = contents.getURL();
      targets.push({
        id: String(id),
        type: 'page',
        url,
        title: String(contents.getTitle?.() || ''),
        webSocketDebuggerUrl: `electron://${id}`,
      });
      const subframes = contents.mainFrame?.frames || [];
      for (const frame of subframes) {
        const frameUrl = typeof frame?.url === 'string' ? frame.url : '';
        if (!SWARM_FRAME_RE.test(frameUrl)) continue;
        const frameId = frame.routingId ?? frame.frameTreeNodeId ?? frameUrl;
        targets.push({
          id: `swarm:${id}:${frameId}`,
          type: 'iframe',
          url: frameUrl,
          title: '',
          webSocketDebuggerUrl: `electron-frame://${id}/${encodeURIComponent(String(frameId))}`,
        });
      }
    }
    return targets;
  }

  function connectFrame(contents, frameKey) {
    const findFrame = () => (contents.mainFrame?.frames || []).find(
      f => String(f.routingId ?? f.frameTreeNodeId ?? f.url) === frameKey,
    );
    const initial = findFrame();
    if (!initial) return Promise.reject(new Error('Swarm iframe target unavailable'));
    const onDestroyed = () => socket.close();
    const socket = createCloseHandle(() => {
      contents.removeListener?.('destroyed', onDestroyed);
    });
    contents.once('destroyed', onDestroyed);
    return Promise.resolve({
      socket,
      onEvent() { return () => {}; },
      send(method, params = {}) {
        if (socket.readyState !== 1 || contents.isDestroyed?.()) {
          return Promise.reject(new Error('Swarm iframe target closed'));
        }
        if (method === 'Page.enable') return Promise.resolve({});
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return Promise.resolve({ identifier: '' });
        if (method === 'Page.removeScriptToEvaluateOnNewDocument') return Promise.resolve({});
        if (method === 'Runtime.evaluate') {
          const frame = findFrame();
          if (!frame || typeof frame.executeJavaScript !== 'function') {
            return Promise.reject(new Error('Swarm iframe target closed'));
          }
          return evaluateOnTarget(script => frame.executeJavaScript(script, false), params);
        }
        return Promise.resolve({});
      },
    });
  }

  function connect(endpointUrl) {
    if (disposed) return Promise.reject(new Error('Powertools bridge disposed'));
    const frameMatch = /^electron-frame:\/\/(\d+)\/(.+)$/.exec(String(endpointUrl || ''));
    if (frameMatch) {
      const contents = tracked.get(Number(frameMatch[1]));
      if (!contents || contents.isDestroyed?.()) return Promise.reject(new Error('Target closed'));
      return connectFrame(contents, decodeURIComponent(frameMatch[2]));
    }
    const pageMatch = /^electron:\/\/(\d+)$/.exec(String(endpointUrl || ''));
    if (!pageMatch) return Promise.reject(new Error(`Unsupported Powertools endpoint: ${endpointUrl}`));
    const id = Number(pageMatch[1]);
    const contents = tracked.get(id);
    if (!isEligibleContents(contents, getDefaultSession())) {
      return Promise.reject(new Error('Hub target unavailable'));
    }

    activeClients.get(id)?.close();

    const mainFrameId = `main-${id}`;
    const listeners = new Set();
    const bindings = new Set();
    const newDocScripts = new Map();
    let scriptSeq = 0;
    let contextId = 1;
    let runtimeEnabled = false;
    let origin = loopbackHttpsOrigin(contents.getURL());

    const emit = event => {
      for (const listener of [...listeners]) {
        try { listener(event); } catch { /* listener error */ }
      }
    };

    const emitContextCreated = () => {
      if (!runtimeEnabled || !origin) return;
      emit({
        method: 'Runtime.executionContextCreated',
        params: {
          context: {
            id: contextId,
            origin,
            auxData: { isDefault: true, frameId: mainFrameId },
          },
        },
      });
    };

    const onDidNavigate = () => {
      contextId += 1;
      const nextOrigin = loopbackHttpsOrigin(contents.getURL());
      if (runtimeEnabled) emit({ method: 'Runtime.executionContextsCleared', params: {} });
      if (!nextOrigin || nextOrigin !== origin) {
        origin = nextOrigin;
        socket.close();
        return;
      }
      emitContextCreated();
    };

    const onDomReady = () => {
      if (socket.readyState !== 1 || contents.isDestroyed?.()) return;
      if (!loopbackHttpsOrigin(contents.getURL())) return;
      for (const source of newDocScripts.values()) {
        void evaluateOnTarget(script => contents.executeJavaScript(script, false), { expression: source });
      }
    };

    const onDestroyed = () => socket.close();

    const record = {
      get contextId() { return contextId; },
      get origin() { return origin; },
      bindings,
      emit,
      close: () => socket.close(),
    };

    const socket = createCloseHandle(() => {
      contents.removeListener?.('did-navigate', onDidNavigate);
      contents.removeListener?.('dom-ready', onDomReady);
      contents.removeListener?.('destroyed', onDestroyed);
      listeners.clear();
      bindings.clear();
      newDocScripts.clear();
      if (activeClients.get(id) === record) activeClients.delete(id);
    });

    activeClients.set(id, record);
    contents.on('did-navigate', onDidNavigate);
    contents.on('dom-ready', onDomReady);
    contents.once('destroyed', onDestroyed);

    return Promise.resolve({
      socket,
      onEvent(listener) {
        if (typeof listener === 'function') listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      send(method, params = {}) {
        if (socket.readyState !== 1 || contents.isDestroyed?.()) {
          return Promise.reject(new Error('调试接口已断开'));
        }
        if (method === 'Page.getFrameTree') {
          return Promise.resolve({ frameTree: { frame: { id: mainFrameId } } });
        }
        if (method === 'Page.enable') return Promise.resolve({});
        if (method === 'Runtime.enable') {
          runtimeEnabled = true;
          emitContextCreated();
          return Promise.resolve({});
        }
        if (method === 'Runtime.addBinding') {
          if (typeof params.name === 'string' && params.name) bindings.add(params.name);
          return Promise.resolve({});
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          const identifier = `doc-${++scriptSeq}`;
          if (typeof params.source === 'string') newDocScripts.set(identifier, params.source);
          return Promise.resolve({ identifier });
        }
        if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
          newDocScripts.delete(params.identifier);
          return Promise.resolve({});
        }
        if (method === 'Runtime.evaluate') {
          if (params.contextId !== undefined && params.contextId !== contextId) {
            return Promise.resolve({ exceptionDetails: { text: 'Execution context changed' } });
          }
          return evaluateOnTarget(script => contents.executeJavaScript(script, false), params);
        }
        return Promise.resolve({});
      },
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    app.removeListener?.('web-contents-created', onWebContentsCreated);
    ipcMain.removeListener?.(HOST_CHANNEL, onHostIpc);
    ipcMain.removeListener?.(PASTE_CHANNEL, onPasteIpc);
    for (const record of [...activeClients.values()]) record.close();
    activeClients.clear();
    tracked.clear();
  }

  return { listTargets, connect, dispose, watchContents };
}

module.exports = {
  HOST_CHANNEL,
  PASTE_CHANNEL,
  createElectronBridge,
  isEligibleContents,
  loopbackHttpsOrigin,
};
