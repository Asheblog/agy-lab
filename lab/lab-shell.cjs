'use strict';

// Injects AGY Lab's shared native-styled UI modules into eligible default-session Hub windows
// (loopback HTTP/HTTPS top-level documents only; built-in browser tabs and plugin iframes are excluded).
// In Powertools builds, Powertools mounts these modules inside its own management page;
// in non-Powertools builds (English / Chinese UI), lab-standalone-host.js adds a native sidebar
// entry and full in-app management page.
const fs = require('node:fs');
const path = require('node:path');
const { isEligibleContents, loopbackHttpsOrigin } = require('./powertools-electron.cjs');

const SHARED_SCRIPTS = [
  'lab-panel-core.js',
  'lab-panel-google.js',
  'lab-panel-chatgpt.js',
  'lab-panel-models.js',
  'lab-panel-env.js',
  'lab-panel-popover.js',
];

function buildInjectionScript(assetsDir, { powertoolsEnabled = false } = {}) {
  const css = fs.readFileSync(path.join(assetsDir, 'lab-panel.css'), 'utf8');
  const scripts = powertoolsEnabled
    ? SHARED_SCRIPTS
    : [...SHARED_SCRIPTS, 'lab-standalone-host.js'];
  const parts = [
    `(() => {
  if (typeof window === 'undefined' || window !== window.top) return;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname) || !['http:', 'https:'].includes(location.protocol)) return;
  let style = document.getElementById('agy-lab-panel-style');
  if (!style) {
    style = document.createElement('style');
    style.id = 'agy-lab-panel-style';
    (document.head || document.documentElement).appendChild(style);
  }
  style.textContent = ${JSON.stringify(css)};
})();`,
  ];
  for (const name of scripts) {
    parts.push(`// --- ${name} ---\n${fs.readFileSync(path.join(assetsDir, name), 'utf8')}`);
  }
  parts.push(`(() => { try { window.dispatchEvent(new CustomEvent('agy-lab-ui-ready')); } catch {} })();`);
  return parts.join('\n\n');
}

function isEligibleHubSender(event, defaultSession) {
  const sender = event?.sender;
  if (!sender || sender.isDestroyed?.()) return false;
  if (sender.session !== defaultSession) return false;
  if (sender.getType?.() === 'webview') return false;
  if (sender.mainFrame && event.senderFrame && event.senderFrame !== sender.mainFrame) return false;
  return Boolean(loopbackHttpsOrigin(event.senderFrame?.url || sender.getURL?.() || ''));
}

function createLabShell({
  app,
  session,
  BrowserWindow,
  powertoolsEnabled = false,
  assetsDir = __dirname,
  onHubReady = null,
} = {}) {
  const readyHubs = new Set();
  let cachedSource = null;

  function loadSource() {
    if (cachedSource !== null) return cachedSource;
    cachedSource = buildInjectionScript(assetsDir, { powertoolsEnabled });
    return cachedSource;
  }

  function watchContents(contents) {
    const defaultSession = session.defaultSession;
    if (!contents || contents.session !== defaultSession) return;
    if (contents.getType?.() === 'webview') return;

    const inject = () => {
      if (!isEligibleContents(contents, session.defaultSession)) {
        readyHubs.delete(contents);
        return;
      }
      let source;
      try {
        source = loadSource();
      } catch (error) {
        console.error('[agy-lab] Failed to read Lab UI assets:', error.message);
        return;
      }
      void Promise.resolve(contents.executeJavaScript(source, false)).then(() => {
        if (!contents.isDestroyed?.() && isEligibleContents(contents, session.defaultSession)) {
          readyHubs.add(contents);
          try { onHubReady?.(contents); } catch { /* listener error isolated */ }
        }
      }).catch(error => {
        console.error('[agy-lab] Failed to inject Lab UI:', error?.message || error);
      });
    };

    const onNavigate = () => {
      if (!isEligibleContents(contents, session.defaultSession)) readyHubs.delete(contents);
    };
    const onDestroyed = () => {
      readyHubs.delete(contents);
      contents.removeListener?.('dom-ready', inject);
      contents.removeListener?.('did-navigate', onNavigate);
    };
    contents.on('dom-ready', inject);
    contents.on('did-navigate', onNavigate);
    contents.once('destroyed', onDestroyed);
  }

  const onWebContentsCreated = (_event, contents) => watchContents(contents);
  app.on('web-contents-created', onWebContentsCreated);

  function liveHubs() {
    const defaultSession = session.defaultSession;
    const list = [];
    for (const contents of [...readyHubs]) {
      if (contents.isDestroyed?.() || !isEligibleContents(contents, defaultSession)) {
        readyHubs.delete(contents);
        continue;
      }
      list.push(contents);
    }
    return list;
  }

  function broadcast(channel, payload) {
    for (const contents of liveHubs()) {
      try { contents.send(channel, payload); } catch { /* window closing */ }
    }
  }

  function openInHub(payload = {}) {
    const hubs = liveHubs();
    if (!hubs.length) return false;
    const focused = BrowserWindow?.getFocusedWindow?.();
    let target = (focused && hubs.find(c => BrowserWindow.fromWebContents?.(c) === focused)) || hubs[0];
    const win = BrowserWindow?.fromWebContents?.(target);
    if (win && !win.isDestroyed?.()) {
      if (win.isMinimized?.()) win.restore?.();
      win.show?.();
      win.focus?.();
    }
    try {
      target.send('agy-lab:open-panel', payload);
      return true;
    } catch {
      return false;
    }
  }

  function dispose() {
    app.removeListener?.('web-contents-created', onWebContentsCreated);
    readyHubs.clear();
  }

  return {
    isEligibleHubSender: event => isEligibleHubSender(event, session.defaultSession),
    broadcast,
    openInHub,
    watchContents,
    dispose,
  };
}

module.exports = {
  buildInjectionScript,
  createLabShell,
  isEligibleHubSender,
};
