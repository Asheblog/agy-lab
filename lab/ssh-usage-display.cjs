'use strict';

// Registered by RemoteManager after it hardens the SSH window. This is a one-way
// numeric display in an isolated world. No preload, IPC, or local Hub privileges.
const WORLD = 17041;
const windows = new Set();
let source;

// The native conversation footer survives send / cancel / dictation changes.
// Chat-composer controls can belong to another pane on the same page.
function watchComposer(route, button, panel) {
  const footer = '[data-agent-composer-root]';
  const secondary = '[data-side-panel-focus-scope="true"],[data-testid="side-question-tab-composer"],[data-testid="subagent-tab-composer"]';
  let frame;
  let root;
  function mount() {
    frame = undefined;
    if (location.origin + location.pathname !== route) return;
    const roots = Array.from(document.querySelectorAll(footer)).filter(item => !item.closest(secondary));
    root = roots.length === 1 ? roots[0] : null;
    const actions = root?.querySelector(':scope > .shrink-0');
    if (!actions) {
      if (panel.matches(':popover-open')) panel.hidePopover();
      button.remove();
      return;
    }
    if (button.nextElementSibling !== actions) actions.before(button);
  }
  mount();
  function hasFooter(node) {
    return node.nodeType === 1 && (node.matches(footer) || node.querySelector(footer));
  }
  const observer = new MutationObserver(changes => {
    if (frame || !changes.some(change => change.target === root ||
        Array.from(change.addedNodes).some(hasFooter) || Array.from(change.removedNodes).some(hasFooter))) return;
    frame = requestAnimationFrame(mount);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => {
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
    button.remove();
    panel.remove();
  };
}

function showMeter(route, stats) {
  if (location.origin + location.pathname !== route) return;
  const reopen = globalThis.labMeter?.route === route && globalThis.labMeter?.panel.matches(':popover-open');
  globalThis.labMeter?.dispose();
  if (!stats) return;

  const { zh, cache, tps, mode } = stats;
  const text = (cn, en) => zh ? cn : en;
  const num = value => value.toLocaleString(zh ? 'zh-CN' : 'en');
  const rate = tps == null ? '—' : num(tps) + ' tok/s';
  const hit = cache == null ? '—' : num(cache) + '%';
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.testid = 'lab-ssh-usage';
  button.className = 'text-muted-foreground hover:text-foreground hover:bg-muted';
  button.style.cssText = 'display:inline-flex;align-items:center;gap:4px;white-space:nowrap;border-radius:12px;padding:3px 6px;font-size:12px;font-variant-numeric:tabular-nums;cursor:pointer';
  button.textContent = tps == null ? text('用量', 'Usage') : rate;
  button.title = text('当前 SSH 会话 · 缓存命中 ', 'SSH conversation · Cache hit ') + hit;
  button.setAttribute('aria-label', button.title + ' · ' + rate);
  const panel = document.createElement('div');
  panel.popover = 'auto';
  panel.style.cssText = 'position:fixed;margin:0;inset:auto;min-width:216px;max-width:92vw;border:1px solid var(--border,#8885);border-radius:12px;padding:13px 16px;background:var(--popover,Canvas);color:var(--popover-foreground,CanvasText);box-shadow:0 6px 28px #0002;font-size:13px;font-variant-numeric:tabular-nums';
  const heading = document.createElement('strong');
  heading.textContent = text('SSH 会话用量', 'SSH conversation');
  panel.append(heading);
  const timing = mode === 'effective' ? text('全程速度', 'Overall speed') : text('生成速度', 'Generation speed');
  for (const [key, value] of [
    [timing, rate], [text('缓存命中', 'Cache hit'), hit],
    [text('输入（含缓存）', 'Input incl. cache'), num(stats.input)],
    [text('输出', 'Output'), num(stats.output)], [text('请求', 'Requests'), num(stats.count)],
  ]) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;justify-content:space-between;gap:18px;margin-top:7px';
    const label = document.createElement('span');
    label.style.opacity = '.72';
    label.textContent = key;
    row.append(label, value);
    panel.append(row);
  }
  document.body.append(panel);
  function open() {
    panel.showPopover();
    const rect = button.getBoundingClientRect();
    panel.style.left = Math.max(8, Math.min(rect.right - panel.offsetWidth, innerWidth - panel.offsetWidth - 8)) + 'px';
    panel.style.top = Math.max(8, rect.top - panel.offsetHeight - 8) + 'px';
  }
  button.addEventListener('click', event => {
    event.stopPropagation();
    if (panel.matches(':popover-open')) return panel.hidePopover();
    open();
  });
  const unmount = watchComposer(route, button, panel);
  if (reopen && button.isConnected) open();
  function dispose() {
    unmount();
    delete globalThis.labMeter;
  }
  globalThis.labMeter = { route, panel, dispose };
}

function registerMeter(contents, hostId, allowedOrigin) {
  let shown;
  function render(conversationId) {
    if ((!source && !shown) || contents.isDestroyed()) return;
    try {
      const url = new URL(contents.getURL());
      if (url.origin !== allowedOrigin() || !['http:', 'https:'].includes(url.protocol) || url.hostname !== '127.0.0.1') return;
      const id = /^\/c\/([a-zA-Z0-9][\w-]{0,127})(?:\/|$)/.exec(url.pathname)?.[1];
      if (conversationId && id !== conversationId) return;
      const stats = id && source ? source(hostId, id) : null;
      if (!shown && !stats) return;
      const payload = JSON.stringify([url.origin + url.pathname, stats]);
      if (shown === payload) return;
      shown = stats ? payload : undefined;
      const code = `{const watchComposer=${watchComposer};(${showMeter})(...${payload});void 0;}`;
      void contents.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]).catch(error => {
        if (contents.isDestroyed() || contents.getURL() !== url.href) return;
        if (shown === payload) shown = undefined;
        console.warn('[agy-lab] SSH usage display unavailable', error.name);
      });
    } catch (error) {
      console.warn('[agy-lab] SSH usage display unavailable', error.name);
    }
  }
  const entry = { hostId, render };
  windows.add(entry);
  contents.on('did-finish-load', () => { shown = undefined; render(); });
  contents.on('did-navigate-in-page', (_event, _url, main) => { if (main) render(); });
  contents.once('destroyed', () => windows.delete(entry));
}

function refreshMeters(hostId, conversationId) {
  for (const entry of windows) {
    if (hostId === undefined || entry.hostId === hostId) entry.render(conversationId);
  }
}

function setMeterSource(read) {
  source = read;
  refreshMeters();
}

module.exports = { registerMeter, setMeterSource, refreshMeters };
