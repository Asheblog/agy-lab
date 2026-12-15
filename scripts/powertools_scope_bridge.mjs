import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const PREFIX = /^\(function\(\)\{(?:'use strict'|"use strict");/;
const SUFFIX = /\}\)\.call\(this\);\s*$/;
const IDENT = /[A-Za-z_$][\w$]*/y;
const NUMBER = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?)n?/y;
const OPERATOR = /(?:\.\.\.|\?\.(?!\d)|=>|\+\+|--|===|!==|(?:\*\*|&&|\|\||\?\?|>>>?|<<|[+*/%&|^!=<>-])=?|[^])/y;
const CONTROL = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
const EXPECT_VALUE = new Set(['return', 'throw', 'case', 'default', 'new', 'delete', 'void', 'typeof', 'in', 'instanceof', 'yield', 'await', 'extends', 'else', 'do', 'var', 'const', 'let']);
const LABEL_STATEMENTS = new Set(['break', 'continue']);
const BLOCK_WORDS = new Set(['else', 'do', 'try', 'finally', 'catch']);
const CONTINUES_EXPRESSION = /^(?:[.(\[,?=+*/%<>&|^-]|`|instanceof$|in$)/;

function error(message) {
  return new Error(`Powertools scope bridge: ${message}`);
}

function lineBreak(char) {
  return char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029';
}

function literalEnd(source, start, quote) {
  let inClass = false;
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      if (quote !== '/' && source[i + 1] === '\r' && source[i + 2] === '\n') i++;
      if (quote === '/' && lineBreak(source[i + 1])) break;
      i++;
    } else if (quote === '/' && ch === '[') inClass = true;
    else if (quote === '/' && ch === ']') inClass = false;
    else if (ch === quote && !inClass) {
      if (quote === '/') {
        while (/[A-Za-z]/.test(source[i + 1] ?? '')) i++;
      }
      return i + 1;
    } else if (lineBreak(ch)) break;
  }
  throw error(`unterminated ${quote === '/' ? 'regular expression' : 'string'} at offset ${start}`);
}

function statementStart(prev, value, newline) {
  return !prev || prev.statementAfter || prev.value === ';' || (newline && (
    (prev.keyword && prev.value === 'return') || prev.labelStatement ||
    (!prev.expectValue && (!CONTINUES_EXPRESSION.test(value) || value === '++' || value === '--'))
  ));
}

function openFrame(token, prev, parent) {
  const { value, start, startsStatement } = token;
  if (value === '(') {
    const fn = parent.pendingFunction;
    parent.pendingFunction = null;
    return { close: ')', fn, control: !fn && prev?.keyword && (CONTROL.has(prev.value) || prev.forAwait) };
  }
  if (value === '[') return { close: ']' };
  const fn = prev?.frame?.fn;
  const classDecl = parent.pendingClass;
  parent.pendingClass = null;
  const block = !!(fn || classDecl || startsStatement || prev?.value === '=>' ||
    (prev?.keyword && BLOCK_WORDS.has(prev.value)) || prev?.value === ')');
  const statement = fn ? fn.declaration : classDecl ? classDecl.declaration :
    block && prev?.value !== '=>' && !(prev?.value === ')' && parent.object);
  return { close: '}', body: fn, block, object: !block, statement, start };
}

function finishToken(token, prev, parent) {
  const { value } = token;
  if (value === 'function' && token.keyword) {
    const async = prev?.value === 'async' && !token.newline;
    parent.pendingFunction = { start: async ? prev.start : token.start,
      declaration: token.startsStatement || (async && prev.startsStatement) };
  }
  if (value === 'class' && token.keyword) parent.pendingClass = { declaration: token.startsStatement };
  token.forAwait = value === 'await' && prev?.keyword && prev.value === 'for';
  token.labelStatement = token.keyword && (LABEL_STATEMENTS.has(value) ||
    (!token.newline && prev?.keyword && LABEL_STATEMENTS.has(prev.value)));
  if (value === '?') parent.questions = (parent.questions ?? 0) + 1;
  if (value === ':') {
    if (parent.questions) parent.questions--;
    else if (parent.block) token.statementAfter = true;
  }
  if (token.frame) token.statementAfter = !!(token.frame.control || token.frame.statement);
  token.expectValue = token.statementAfter || (token.keyword ? EXPECT_VALUE.has(value) :
    token.kind === 'punctuation' && ![')', ']', '}', '.', '?.'].includes(value) &&
    (!['++', '--'].includes(value) || prev?.expectValue));
}

// Delimiter frames distinguish statement bodies from expressions so `/` can be
// read in context. A template contributes one token; its interpolations reuse
// the same delimiter stack, including nested templates and regex literals.
function* outerTokens(source, start, end) {
  const stack = [{ block: true }];
  let prev, newline = false;
  for (let i = start; i < end;) {
    const parent = stack.at(-1);
    const ch = source[i], next = source[i + 1];
    if (parent.template && ch !== '`') {
      if (ch === '\\') i += 2;
      else if (ch === '$' && next === '{') {
        stack.push({ close: '}', interpolation: true });
        prev = undefined;
        i += 2;
      } else i++;
      continue;
    }
    if (/\s/.test(ch)) {
      newline ||= lineBreak(ch);
      i++;
      continue;
    }
    if (ch === '/' && (next === '/' || next === '*')) {
      if (next === '/') {
        i += 2;
        while (i < end && !lineBreak(source[i])) i++;
      } else {
        const close = source.indexOf('*/', i + 2);
        if (close < 0 || close >= end) throw error(`unterminated comment at offset ${i}`);
        newline ||= /[\n\r\u2028\u2029]/.test(source.slice(i + 2, close));
        i = close + 2;
      }
      continue;
    }
    const token = readToken(source, i, prev, parent, newline);
    i = token.end;
    newline = false;
    if (ch === '`' && !parent.template) {
      stack.push({ template: token });
      continue;
    }
    if (ch === '`') {
      stack.pop();
      token.start = parent.template.start;
      token.newline = parent.template.newline;
      token.startsStatement = parent.template.startsStatement;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      if (stack.length === 1) yield token;
      const frame = openFrame(token, prev, parent);
      stack.push(frame);
      prev = { ...token, expectValue: true, statementAfter: !!frame.block };
      continue;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (parent.close !== ch) throw error(`unexpected ${ch} at offset ${token.start}`);
      stack.pop();
      if (parent.interpolation) continue;
      token.frame = parent;
      token.startsStatement = false;
    }
    finishToken(token, prev, stack.at(-1));
    if (stack.length === 1) yield token;
    prev = token;
  }
  if (stack.length !== 1) throw error('unclosed renderer delimiter');
}

function readToken(source, start, prev, parent, newline) {
  const ch = source[start];
  let value, kind, end;
  if (ch === '"' || ch === "'" || (ch === '/' && ((prev?.expectValue ?? true) || (newline && prev.labelStatement)))) {
    end = literalEnd(source, start, ch);
    value = ch;
    kind = 'literal';
  } else if (ch === '`') {
    value = ch;
    end = start + 1;
    kind = 'literal';
  } else {
    IDENT.lastIndex = NUMBER.lastIndex = OPERATOR.lastIndex = start;
    const word = IDENT.exec(source);
    const number = !word && NUMBER.exec(source);
    value = (word || number || OPERATOR.exec(source))[0];
    end = start + value.length;
    kind = word ? 'word' : number ? 'literal' : 'punctuation';
  }
  const keyword = kind === 'word' && !['.', '?.'].includes(prev?.value);
  const startsStatement = !!parent.block && (statementStart(prev, value, newline) ||
    (value === 'function' && prev?.value === 'async' && prev.startsStatement && !newline));
  return { value, kind, start, end, keyword, startsStatement, newline };
}

const FUNCTION_NAME = /^(?:async\s+)?function\s*(?:\*\s*)?([A-Za-z_$][\w$]*)\s*\(/;
const DIRECT_CALLABLE = /^(?:(?:async\s+)?function\b|(?:async\s+)?(?:[A-Za-z_$][\w$]*|\([^]*?\))\s*=>)/;
const REACT_WRAPPER = /^(?:[\w$]+\.)?(?:memo|forwardRef)\(\s*/;

function callableExpression(source) {
  let body = source;
  while (REACT_WRAPPER.test(body)) body = body.replace(REACT_WRAPPER, '');
  return DIRECT_CALLABLE.test(body) ? body : '';
}

function collectBindings(source, start, end) {
  const bindings = new Map(), assignments = new Map();
  let declaration, previous;
  const recent = [];
  function add(name, body, kind) {
    bindings.set(name, { name, body, kind });
  }
  function saveDeclaration() {
    if (!declaration.name) return;
    const body = declaration.valueStart == null ? '' : source.slice(declaration.valueStart, previous.end);
    if (body || !bindings.has(declaration.name)) add(declaration.name, body, declaration.kind);
  }
  for (const token of outerTokens(source, start, end)) {
    const { value, kind, startsStatement } = token;
    if (declaration && (value === ';' || value === ',' || startsStatement)) {
      saveDeclaration();
      declaration = value === ',' ? { kind: declaration.kind } : undefined;
    } else if (declaration) {
      if (!declaration.headSeen && kind === 'word') declaration.name = value;
      if (declaration.initializing && declaration.valueStart == null) declaration.valueStart = token.start;
      declaration.headSeen = true;
      if (value === '=') declaration.initializing = true;
    }
    if (startsStatement && ['var', 'const', 'let'].includes(value)) declaration = { kind: value };
    if (token.frame?.body?.declaration) {
      const body = source.slice(token.frame.body.start, token.end);
      const name = body.match(FUNCTION_NAME)?.[1];
      if (name) add(name, body, 'function');
    }
    recent.push(token);
    if (recent.length > 6) recent.shift();
    const [before, object, dot, property, eq, rhs] = recent;
    if (object?.kind === 'word' && !['.', '?.'].includes(before?.value) && dot?.value === '.' && eq?.value === '=') {
      const key = property.value;
      if (key === 'CascadeConfigSchema' || key === 'ConversationAnnotationsSchema' ||
        (key === 'displayName' && /^(['"])CompactTooltip(?:BaseUi)?\1$/.test(source.slice(rhs.start, rhs.end)))) {
        if (!assignments.has(key)) assignments.set(key, new Set());
        assignments.get(key).add(object.value);
      }
    }
    previous = token;
  }
  if (declaration) saveDeclaration();
  return { bindings, assignments };
}

// Source fingerprints match the reviewed Powertools native resolver. The
// payload keeps original minified names; the runtime resolver owns public aliases.
const has = (...parts) => source => parts.every(part => source.includes(part));
const short = (max, predicate) => source => source.length < max && predicate(source);
const REQUIRED = {
  HC: has('defaultOpen:', 'matchTriggerWidth:', 'disableMobileSheet:'),
  IC: has('startDragTracking:', 'popover-trigger-element', 'asChild:'),
  JC: s => has('arrowNavigable:', 'matchTriggerWidth:')(s) &&
    ['scrollContainerClassName:', 'collisionAvoidance:', 'contentRef.current='].some(part => s.includes(part)),
  KC: short(900, s => has('asChild:', 'isMobile:', 'setIsOpen:')(s) && !s.includes('openOnMouseDown:')),
  GC: has('tooltipPlace:', 'secondaryAction:', 'main-row-trigger'),
  Uy: has('paddingClassName:', 'computedAriaLabel:', 'asChild:'),
  XP: has('onCheckedChange:', 'aria-describedby', 'role:"switch"'),
  UP: s => s.startsWith('({label:') && has('rightElement:', 'extraContent:', 'descriptionId:')(s) && !s.includes('options:'),
  TP: short(400, has('agy-card bg-transparent rounded-xl border border-border overflow-hidden divide-y divide-border')),
  VP: has('headerRight:', 'defaultCollapsed:', 'forceExpanded:'),
  dq: s => s.startsWith('({name:') && has('google-symbols', 'Icon')(s),
  k0: s => s.startsWith('({trigger:') && has('triggerVisible:', 'onCollapseComplete:', 'defaultExpanded:')(s),
  kT: has('ownsHighlight:', 'onHighlightExit:', 'onSearchQueryChange:'),
  lT: short(1000, has('asChild:', 'openOnHover:', 'closeDelay:', '"data-no-drag"')),
  mT: has('collisionBoundary:', 'pad:', 'alignOffset:', 'keepMounted:'),
  nT: has('highlighted:', 'selected:', 'action:', 'description:', 'managedHighlight:'),
  HU: short(150, has('sourceTrajectoryStepInfo?.stepIndex')),
  Wb: has('.$typeName=', '.members', 'oneof', 'Object.create'),
  IJ: has('._dirtyElements', '._dirtyLeaves', '._parsed=!0', 'JSON.parse'),
  LN: s => has('JSON.stringify', 'version:1')(s) &&
    (has('contextScope', 'chunk.case')(s) || has('singleParagraph', 'type:"root"')(s)),
};
const OPTIONAL = {
  um: has('showNotification', 'plainTextFallback:', 'autoDismissMs:', 'primaryActionLabel:'),
  Wz: s => s.startsWith('({children:') && has('closeButtonPosition:', 'scrollToBottomOnOpen:')(s),
  MUa: short(220, s => has('ContextScopeItemSchema', 'absoluteUri:')(s) && !s.includes('switch(') &&
    /^function\s+[\w$]+\(\w+,\w+\)\{[\w$]+\(\w+,/.test(s)),
  Shd: short(200, s => has('ContextScopeItemSchema', 'absoluteUri:')(s) &&
    /scopeItem:\{case:[A-Za-z_$]/.test(s) && !s.includes('switch(')),
  Gy: short(300, has('.isCollapsed()', '.insertNodes(', 'discrete:!0')),
  createProjectMsg: short(400, has('projectResources:{resources:', 'isWorkspaceOnly:', 'fileAccessPolicy:')),
  markdown: has('plannerResponse', 'disableBrowserPreview:', 'latexFeature'),
  convActions: has('forceStopCascadeTree:', 'deleteCascadeTrajectory:', 'handleMarkAsRead:', 'handleMarkAsUnread:', 'handleUnpin:'),
};
const REQUIRED_HOOKS = {
  resolve: short(900, has('lookupCustomModelInfo', 'customModelInfoOverride', 'checkpointConfig=void 0')),
  segment: has('getStepRendererConfig:', 'hasBeenCollapsed:', 'leadingSteps:'),
  menu: s => /^function\s+[\w$]+\(\w+,\{onRenameClick:/.test(s) && has('onRestoreClick:', 'onCreateGroup:')(s),
};
const OPTIONAL_HOOKS = {
  sidebarItems: s => has('onlyShowFirstFewConvos', 'show-more-')(s) &&
    (s.includes('See all (') || has('type:"show-more"', 'chrome.i18n.getMessage(')(s)),
  nativeContextMenu: short(600, has('showContextMenu', 'Failed to display native context menu')),
};

function selectBindings({ bindings, assignments }) {
  const candidates = [...bindings.values()].map(entry => ({ ...entry, callable: callableExpression(entry.body) }));
  const exports = new Set(), hooks = new Set(), missing = [];
  function select(key, names, required, strict = required) {
    if (names.length === 1) {
      exports.add(names[0]);
      return names[0];
    }
    if (names.length ? strict : required) missing.push(`${key} (${names.join(',') || 'missing'})`);
  }
  for (const [key, predicate] of Object.entries({ ...REQUIRED, ...OPTIONAL })) {
    select(key, candidates.filter(e => e.callable && predicate(e.callable)).map(e => e.name), key in REQUIRED);
  }
  for (const [key, predicate] of Object.entries({ ...REQUIRED_HOOKS, ...OPTIONAL_HOOKS })) {
    const matches = candidates.filter(e => predicate(e.callable || e.body)).map(e => e.name);
    const name = select(key, matches, key in REQUIRED_HOOKS, true);
    if (!name) continue;
    const entry = bindings.get(name);
    if (entry.kind !== 'function') missing.push(`${key} (${name} is not a top-level function declaration)`);
    else hooks.add(name);
    if (key !== 'resolve') continue;
    const clone = entry.body.match(/=([\w$]+)\([\w$]+\.CascadeConfigSchema,/)?.[1];
    if (clone && DIRECT_CALLABLE.test(bindings.get(clone)?.body ?? '')) exports.add(clone);
    else missing.push('protobuf clone (missing)');
  }
  for (const [key, property] of [['I', 'CascadeConfigSchema'], ['YF', 'ConversationAnnotationsSchema'], ['Sy', 'displayName']]) {
    const names = [...(assignments.get(property) ?? [])].filter(name => bindings.has(name));
    select(key, names, key !== 'YF');
  }
  if (missing.length) throw error(`incompatible renderer: ${missing.join('; ')}`);
  return { exports, hooks };
}

function bridgeCode({ exports, hooks }) {
  let local = '__agyBridge';
  while ([...exports].some(name => name.startsWith(local))) local += '_';
  const names = { exports: `${local}Exports`, originals: `${local}Originals`, hooks: `${local}Hooks`, tramps: `${local}Trampolines` };
  return `\n;(()=>{\n${Object.values(names).map(name =>
    `const ${name}=globalThis.${name.slice(local.length).replace(/^/, '__agyScope')}=Object.create(null);`).join('\n')}\n${
    [...exports].map(name => `${names.exports}[${JSON.stringify(name)}]=${name};`).join('\n')}\n${
    [...hooks].map(name => {
      const key = JSON.stringify(name);
      const original = `${names.originals}[${key}]`;
      const hook = `${names.hooks}[${key}]`;
      return `if(typeof ${name}!=="function")throw Error("Powertools scope bridge: ${name} is not a function");\n` +
        `${original}=${hook}=${name};\n${name}=${names.tramps}[${key}]=function(){` +
        `return (typeof ${hook}==="function"?${hook}:${original}).apply(this,arguments);};`;
    }).join('\n')}\n})();\n`;
}

export function injectScopeBridge(source) {
  const prefix = source.match(PREFIX);
  const suffix = source.match(SUFFIX);
  if (!prefix || !suffix) return source;
  const bridge = bridgeCode(selectBindings(collectBindings(source, prefix[0].length, suffix.index)));
  return source.slice(0, suffix.index) + bridge + source.slice(suffix.index);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(injectScopeBridge(readFileSync(0, 'utf8')));
  } catch (cause) {
    console.error(cause.message);
    process.exitCode = 1;
  }
}
