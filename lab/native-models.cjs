'use strict';

// Registers saved external connections in the language server's model catalogue.
// Each family has one model per reasoning effort, bound to a placeholder enum. Bindings
// are persisted so the same selection keeps its enum across restarts.
const fs = require('node:fs');
const path = require('node:path');
const { effortsFor } = require('./reasoning.cjs');
const { speedsFor } = require('./subscription-speed.cjs');
const {
  HOST_OUTPUT_RESERVE, MAX_CONTEXT_TOKENS, executionLimit, executionWindows, plannerLimits,
} = require('./execution-context.cjs');

// Declare only formats the wire adapters can encode. Undeclared PDF, audio and video
// stay on the host's native file-path fallback.
const TEXT_MIME_TYPES = Object.freeze({
  'text/*': true,
  'text/plain': true,
  'text/csv': true,
  'text/markdown': true,
  'text/html': true,
  'text/css': true,
  'text/javascript': true,
  'text/x-typescript': true,
  'text/x-python': true,
  'text/xml': true,
  'application/json': true,
});
const SUPPORTED_MIME_TYPES = Object.freeze({
  ...TEXT_MIME_TYPES,
  'image/png': true,
  'image/jpeg': true,
  'image/gif': true,
  'image/webp': true,
  'image/svg+xml': true,
});

const MODEL_PREFIX = 'agy-ext-';
// Double hyphen avoids colliding with any regular connection group id (which strips hyphens).
const ORCHESTRATOR_EXEC_PREFIX = 'agy-ext--exec-';
const SLOT_FIRST = 1200;
const SLOT_LAST = 1650;
// A connection's context size is the point where the language server compacts the history.
// The host compacts at maxTokens - max(maxOutputTokens, HOST_OUTPUT_RESERVE), so the catalogue
// declares that much more. The macOS build lifts the host's 256K cap (scripts/bundle_context.py).
const DEFAULT_CONTEXT_TOKENS = 512000;
const MIN_CONTEXT_TOKENS = 8000;
const OUTPUT_TOKENS = 32768;
// OpenAI lists 128K output for GPT-5 and later (GPT-6.2 Sol/Astra checked 2026-11-26).
const GPT_OUTPUT_TOKENS = 128000;
const GPT_MODEL_PATTERN = /(?:^|\/)(?:gpt(?:[-.\s_]|$)|o[1-9](?:[-.\s_]|$)|chatgpt)/i;
const OPENAI_HOSTS = new Set(['api.openai.com', 'chatgpt.com']);
// Canonical OpenAI Blossom mark (24x24 viewBox, single solid fill path).
const OPENAI_BLOSSOM_PATH =
  'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9' +
  'A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966' +
  ' 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24' +
  'a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729z' +
  'm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813' +
  'v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944z' +
  'm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0' +
  'l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464z' +
  'M2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543' +
  '-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872z' +
  'm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913' +
  'a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667z' +
  'm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974' +
  'a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66z' +
  'M8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537' +
  'l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813z' +
  'm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z';

function buildOpenAiIconUri(fill) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="${fill}" d="${OPENAI_BLOSSOM_PATH}"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

const OPENAI_ICON_DETAILS = Object.freeze({
  uri: buildOpenAiIconUri('#18181B'),
  darkUri: buildOpenAiIconUri('#F4F4F5'),
});

function iconDetailsFor(connection) {
  if (!connection) return undefined;
  if (connection.authType === 'siwc') return OPENAI_ICON_DETAILS;
  if (GPT_MODEL_PATTERN.test(String(connection.model || '').trim())) return OPENAI_ICON_DETAILS;
  if (connection.baseUrl) {
    try {
      if (OPENAI_HOSTS.has(new URL(connection.baseUrl).hostname.toLowerCase())) return OPENAI_ICON_DETAILS;
    } catch { /* ignore invalid baseUrl */ }
  }
  return undefined;
}

function outputTokensFor(connection, contextTokens) {
  const limit = /^gpt-([5-9]|\d{2,})/i.test(connection.model) ? GPT_OUTPUT_TOKENS : OUTPUT_TOKENS;
  return Math.min(limit, Math.floor(contextTokens / 2));
}

function groupId(connection) {
  return MODEL_PREFIX + connection.id.replace(/-/g, '').slice(0, 12);
}

function title(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function connectionLabel(connection) {
  const provider = connection.authType === 'siwc' ? 'ChatGPT 订阅' : new URL(connection.baseUrl).host;
  return `${connection.model} · ${provider}`;
}

function groupsFor(connection) {
  const group = groupId(connection);
  const label = connection.label ?? connectionLabel(connection);
  const efforts = effortsFor(connection);
  const contextTokens = connection.contextTokens || DEFAULT_CONTEXT_TOKENS;
  const iconDetails = iconDetailsFor(connection);
  const base = {
    connectionId: connection.id,
    contextTokens,
    outputTokens: outputTokensFor(connection, contextTokens),
    ...(connection.supportsImages === true && { supportsImages: true }),
    ...(iconDetails ? { iconDetails } : {}),
  };

  // Keep the effort suffix last so the host can match its variant to the family.
  function family(group, label, serviceTier) {
    const model = serviceTier ? { ...base, serviceTier } : base;
    const variants = efforts.length ? efforts.map(effort => ({
      id: `${group}-${effort}`, label: `${label} (${title(effort)})`, ...model, effort,
    })) : [{ id: group, label, ...model }];
    return { group, label, variants };
  }

  const groups = [family(group, label)];
  for (const speed of speedsFor(connection)) {
    if (connection[speed.field] === true) groups.push(family(`${group}-${speed.id}`, `${label} ${speed.label}`, speed.id));
  }
  return groups;
}

function variantsFor(connection) {
  return groupsFor(connection).flatMap(group => group.variants);
}

function executorVariant(connection, variant, contextTokens, alternate = false) {
  const base = ORCHESTRATOR_EXEC_PREFIX + variant.id.slice(MODEL_PREFIX.length);
  return {
    ...variant,
    id: alternate ? base + '--ctx' + contextTokens : base,
    contextTokens,
    outputTokens: outputTokensFor(connection, contextTokens),
    orchestratorExec: true,
  };
}

function executorVariants(catalogue, connections, variants) {
  const planners = plannerLimits(catalogue, variants);
  const byConnection = new Map(connections.map(row => [row.id, row]));
  const windows = new Map();
  const base = [], extra = [];
  for (const variant of variants) {
    const row = byConnection.get(variant.connectionId);
    if (!windows.has(row.id)) windows.set(row.id, executionWindows(row, variant.contextTokens, planners));
    const limits = windows.get(row.id);
    const companion = executorVariant(row, variant, limits.base);
    if (limits.tagDescription) companion.tagDescription = limits.tagDescription;
    base.push(companion);
    for (const [index, tokens] of limits.extra.entries()) {
      const item = executorVariant(row, variant, tokens, true);
      // A budget edit must not retire a new enum. A slot never changes model, effort or speed.
      item.binding = companion.id + '--window' + index;
      extra.push(item);
    }
  }
  return base.concat(extra).filter(item => !Object.hasOwn(catalogue.models ?? {}, item.id));
}

class SlotTable {
  constructor(file) {
    this.file = file;
    this.state = {};
  }

  readState() {
    if (!this.file) return this.state;
    return fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
  }

  saveState(state) {
    if (!this.file) {
      this.state = state;
      return;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
  }

  assign(ids, reserved) {
    const { officialSlots = [], ...bindings } = this.readState();
    const official = new Set(officialSlots);
    for (const slot of reserved) {
      if (slot >= SLOT_FIRST && slot <= SLOT_LAST) official.add(slot);
    }
    // Native preferences store enums, so retired slots must not point to a different Lab variant.
    const taken = new Set([...official, ...Object.values(bindings)]);
    const active = {};
    let changed = official.size !== officialSlots.length;
    let free = SLOT_FIRST;
    for (const id of ids) {
      const saved = bindings[id];
      if (saved !== undefined && !official.has(saved)) {
        active[id] = saved;
        continue;
      }
      while (taken.has(free)) free++;
      if (free > SLOT_LAST) continue;
      active[id] = bindings[id] = free;
      taken.add(free++);
      changed = true;
    }
    if (changed) this.saveState({ ...bindings, officialSlots: [...official] });
    return active;
  }
}

function placeholderNumber(value) {
  const match = /^MODEL_PLACEHOLDER_M(\d+)$/.exec(value || '');
  return match ? Number(match[1]) : undefined;
}

function catalogueEntry(variant, slot) {
  const supportsImages = variant.supportsImages === true;
  return {
    displayName: variant.label,
    model: `MODEL_PLACEHOLDER_M${slot}`,
    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
    modelProvider: 'MODEL_PROVIDER_GOOGLE',
    supportsImages,
    supportedMimeTypes: { ...(supportsImages ? SUPPORTED_MIME_TYPES : TEXT_MIME_TYPES) },
    supportsThinking: Boolean(variant.effort),
    recommended: true,
    ...(variant.tagDescription && { tagDescription: variant.tagDescription }),
    maxTokens: variant.contextTokens + Math.max(variant.outputTokens, HOST_OUTPUT_RESERVE),
    maxOutputTokens: variant.outputTokens,
    quotaInfo: { remainingFraction: 1 },
    ...(variant.iconDetails ? { iconDetails: variant.iconDetails } : {}),
  };
}

// Adds the external models to a fetchAvailableModels response. Families whose ids clash
// with official models are skipped rather than overriding the official entry.
function injectCatalogue(catalogue, connections, slotTable, { includeOrchestratorExec = false } = {}) {
  const official = catalogue.models || {};
  const reserved = Object.values(official).map(entry => placeholderNumber(entry.model)).filter(Number.isInteger);
  const groups = connections.flatMap(groupsFor).filter(group => {
    const clash = group.variants.some(variant => variant.id in official) || group.group in (catalogue.groupedModels || {});
    if (clash) console.error(`外部模型 ${group.label} 与官方模型重名，已跳过。`);
    return !clash;
  });
  const regularVariants = groups.flatMap(group => group.variants);
  const execVariants = includeOrchestratorExec ? executorVariants(catalogue, connections, regularVariants) : [];
  const requested = [...regularVariants, ...execVariants];
  const binding = variant => variant.binding ?? variant.id;
  const slots = slotTable.assign(requested.map(binding), reserved);
  const variants = requested.filter(variant => Object.hasOwn(slots, binding(variant)));
  const skipped = requested.filter(variant => !Object.hasOwn(slots, binding(variant)));
  if (skipped.length) {
    console.error(`外部模型编号已用完，已跳过：${skipped.map(({ id, label }) => `${label} [${id}]`).join('、')}`);
  }
  const ids = variants.map(variant => variant.id);
  if (!variants.length) return { catalogue, variants: new Map(), skipped };
  const models = { ...official };
  for (const variant of variants) models[variant.id] = catalogueEntry(variant, slots[binding(variant)]);
  const groupedModels = { ...catalogue.groupedModels };
  for (const group of groups) {
    const efforts = group.variants.filter(variant => variant.effort && Object.hasOwn(slots, variant.id))
      .map(variant => variant.effort);
    if (efforts.length) {
      groupedModels[group.group] = {
        displayName: group.label,
        supportedThinkingLevels: efforts.map(effort => ({ thinkingSuffix: effort, thinkingDisplayName: title(effort) })),
      };
    }
  }
  // The picker shows only the first group of the Recommended sort. Orchestrator-only models
  // and hidden execution-context companions go into a trailing group.
  const orchestratorOnly = new Set(connections.filter(item => item.orchestratorOnly).map(item => item.id));
  const hiddenIds = variants
    .filter(item => item.orchestratorExec || orchestratorOnly.has(item.connectionId))
    .map(item => item.id);
  const listedIds = ids.filter(id => !hiddenIds.includes(id));
  const hiddenGroups = hiddenIds.length ? [{ modelIds: hiddenIds }] : [];
  const agentModelSorts = (catalogue.agentModelSorts || []).map(sort => {
    const [first, ...rest] = sort.groups || [];
    return { ...sort, groups: [{ ...first, modelIds: [...(first?.modelIds || []), ...listedIds] }, ...rest, ...hiddenGroups] };
  });
  return {
    catalogue: { ...catalogue, models, groupedModels, agentModelSorts },
    variants: new Map(variants.map(variant => [variant.id, variant])),
    skipped,
  };
}

function resolveVariant(modelId, connections) {
  if (!modelId?.startsWith(MODEL_PREFIX)) return undefined;
  const isExec = modelId.startsWith(ORCHESTRATOR_EXEC_PREFIX);
  const suffix = isExec && /--ctx([1-9]\d{0,7})$/.exec(modelId);
  const base = suffix ? modelId.slice(0, suffix.index) : modelId;
  const regularId = isExec ? MODEL_PREFIX + base.slice(ORCHESTRATOR_EXEC_PREFIX.length) : base;
  for (const connection of connections) {
    const variant = variantsFor(connection).find(item => item.id === regularId);
    if (!variant) continue;
    if (!isExec) return variant;
    const tokens = suffix ? Number(suffix[1]) : variant.contextTokens;
    if (tokens > MAX_CONTEXT_TOKENS) return undefined;
    return executorVariant(connection, variant, executionLimit(connection, tokens), Boolean(suffix));
  }
  return undefined;
}

// Returns a usable context size, or undefined when `value` is not one.
function contextTokensOf(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= MIN_CONTEXT_TOKENS && number <= MAX_CONTEXT_TOKENS ? number : undefined;
}

module.exports = {
  DEFAULT_CONTEXT_TOKENS, MODEL_PREFIX, OPENAI_ICON_DETAILS,
  ORCHESTRATOR_EXEC_PREFIX, SUPPORTED_MIME_TYPES, SlotTable, connectionLabel, contextTokensOf, groupsFor, iconDetailsFor,
  injectCatalogue, resolveVariant, variantsFor,
};
