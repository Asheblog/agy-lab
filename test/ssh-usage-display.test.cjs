'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const { registerMeter, setMeterSource } = require('../lab/ssh-usage-display.cjs');

function element() {
  return {
    style: {}, dataset: {}, nodeType: 1, isConnected: false,
    append() {}, setAttribute() {}, addEventListener() {}, matches: () => false, querySelector: () => null,
    remove() { this.isConnected = false; this.nextElementSibling = null; },
  };
}

// Only the main footer and its direct action group are stable across native
// send, recording and cancel states. No browser or simulated user actions.
function footer(side = false) {
  const root = element();
  root.matches = selector => selector === '[data-agent-composer-root]';
  root.closest = selector => side && selector.includes('data-side-panel-focus-scope') ? root : null;
  root.querySelector = selector => selector === ':scope > .shrink-0' ? root.actions : null;
  root.actions = {
    before(button) {
      root.button = button;
      button.nextElementSibling = this;
      button.isConnected = true;
    },
  };
  return root;
}

test('SSH meter tracks only the main footer through late mount, replacement and disconnect', t => {
  const location = new URL('https://127.0.0.1:12345/c/active');
  const contents = new EventEmitter();
  const side = footer(true), main = footer(), other = footer();
  const roots = [side];
  let notify, pending, disconnected;
  const context = vm.createContext({
    location, document: {
      body: element(), createElement: element,
      querySelectorAll: selector => roots.filter(root => root.matches(selector)),
    },
    MutationObserver: class {
      constructor(callback) { notify = callback; }
      observe() {}
      disconnect() { disconnected = true; }
    },
    requestAnimationFrame(callback) { pending = callback; return 1; },
    cancelAnimationFrame() { pending = null; },
  });
  function change(target, addedNodes, removedNodes = []) {
    notify([{ target, addedNodes, removedNodes }]);
    const callback = pending;
    pending = null;
    callback?.();
  }
  contents.getURL = () => location.href;
  contents.isDestroyed = () => false;
  contents.executeJavaScriptInIsolatedWorld = async (_, [{ code }]) => vm.runInContext(code, context);
  registerMeter(contents, 'host', () => location.origin);
  t.after(() => { contents.emit('destroyed'); setMeterSource(null); });
  setMeterSource(() => ({ input: 20, output: 10, count: 1, tps: 50 }));
  assert.equal(side.button, undefined);
  roots.push(main);
  change(context.document.body, [main]);
  const button = main.button;
  assert.equal(button.dataset.testid, 'lab-ssh-usage');
  assert.equal(button.textContent, '50 tok/s');
  change(main.actions, [element()]);
  assert.equal(button.nextElementSibling, main.actions);
  roots.push(other);
  change(context.document.body, [other]);
  assert.equal(button.isConnected, false);
  roots.splice(1, 1);
  change(context.document.body, [], [main]);
  assert.equal(other.button, button);
  assert.equal(button.nextElementSibling, other.actions);
  setMeterSource(null);
  assert.equal(button.isConnected, false);
  assert.equal(disconnected, true);
  assert.equal(context.labMeter, undefined);
});
