'use strict';

// A Google-mode agent can report a failed local Gemini dispatch as a tool
// result. Recover only searches we actually offered and emitted in this scope.
// No access token, original question or project is retained between requests.
const { createHash } = require('node:crypto');
const { declaredToolNames, extractConversationId } = require('./external-activity.cjs');
const { MODEL_PREFIX } = require('./native-models.cjs');
const { signatureFrom } = require('./responses-output.cjs');

const SEARCH_PATH = '/v1internal:generateContent';
const CATALOGUE_PATH = '/v1internal:fetchAvailableModels';
const SEARCH_REQUIRES_GOOGLE = 'AGY_LAB_SEARCH_REQUIRES_GOOGLE';
const MAX_CALLS = 128;
const PENDING_MS = 120_000;
const MAX_OUTPUT = 64 * 1024;

function fingerprint(...fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function localSearchMiss(error) {
  if (typeof error !== 'string') return false;
  const message = error.replace(/^(?:Encountered error in tool execution|Error): /, '');
  if (message.startsWith('GenerateContent failed: Error 400, Message: ' + SEARCH_REQUIRES_GOOGLE + ' ')) return true;
  return /^GenerateContent failed: Error 404, Message: Unknown (?:CLI|local Gemini) model or request(?:, Status: *, Details: \[\])?$/.test(message);
}

function searchText(call) {
  if (call?.name !== 'search_web') return;
  const { query, domain } = call.args ?? {};
  if (typeof query !== 'string' || !query.trim() || query.length > 16_384) return;
  if (domain != null && (typeof domain !== 'string' || domain.length > 512)) return;
  return domain?.trim() ? query + ' site:' + domain.trim() : query;
}

function searchRequest(project, model, text) {
  return {
    project, model, requestType: 'web_search',
    request: {
      contents: [{ role: 'user', parts: [{ text }] }],
      systemInstruction: { role: 'user', parts: [{
        text: 'Search the web for the query and summarize relevant information with sources.',
      }] },
      generationConfig: { candidateCount: 1 },
      tools: [{ googleSearch: {} }],
    },
  };
}

// Only return visible text and web citations to the caller. The Cloud Code
// envelope also contains private Google metadata and may include reasoning.
function searchOutput(document) {
  const candidate = document?.response?.candidates?.[0];
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts) || (candidate.finishReason && candidate.finishReason !== 'STOP')) return;
  const summary = parts.filter(p => !p?.thought && typeof p?.text === 'string').map(p => p.text).join('').trim();
  if (!summary || summary.length > MAX_OUTPUT) return;
  const sources = new Map();
  const chunks = candidate.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return;
  for (const chunk of chunks) {
    const { title, uri } = chunk?.web ?? {};
    if (typeof uri !== 'string' || !/^https?:\/\//i.test(uri) || !URL.canParse(uri)) continue;
    const link = new URL(uri);
    if (link.username || link.password) continue;
    const label = typeof title === 'string' ? title.replace(/[\[\]\\\s]+/g, ' ').trim() : '';
    sources.set(link.href, label || link.hostname);
  }
  if (!sources.size) return;
  const lines = [...sources].map(([url, title], i) => `[${i + 1}] [${title}](${url})`);
  const output = summary + '\n\nSources:\n' + lines.join('\n');
  return output.length <= MAX_OUTPUT ? { output } : undefined;
}

async function runSearch(getModel, post, project, text) {
  try {
    const model = await getModel();
    if (!model) return { error: 'Google WebSearch: no available search model for the current account.' };
    const response = await post(SEARCH_PATH, searchRequest(project, model, text));
    return searchOutput(response) ?? { error: 'Google WebSearch returned no usable search result.' };
  } catch (error) {
    const status = Number.isInteger(error.statusCode) ? 'HTTP ' + error.statusCode : 'request or response error';
    return { error: 'Google WebSearch failed (' + status + ').' };
  }
}

function searchForTurn(post, project) {
  let catalogue;
  async function getModel() {
    catalogue ??= post(CATALOGUE_PATH, { project });
    const { webSearchModelIds, models } = await catalogue;
    if (!Array.isArray(webSearchModelIds) || !models) return;
    return webSearchModelIds.find(id => typeof id === 'string' && id && !id.startsWith(MODEL_PREFIX) &&
      Object.hasOwn(models, id) && models[id] && !models[id].disabled);
  }
  return text => runSearch(getModel, post, project, text);
}

function* searchResults(contents) {
  const pending = new Map();
  for (const content of contents) {
    for (const part of content.parts ?? []) {
      const call = part.functionCall;
      const text = content.role === 'model' && searchText(call);
      if (text) {
        // Some hosts strip both IDs. A restored Responses signature carries
        // the provider's actual ID; never guess between parallel calls.
        const id = call.id || signatureFrom(part.thoughtSignature)?.call.call_id;
        pending.set(id, text);
      }
      const result = part.functionResponse;
      if (result?.name !== 'search_web') continue;
      const id = result.id || (pending.size === 1 && pending.keys().next().value);
      if (!id || !pending.has(id)) continue;
      yield { result, id, query: pending.get(id) };
      pending.delete(id);
    }
  }
}

function searchTurn(calls, scope, offered, search) {
  function emitted(parts) {
    if (!offered) return;
    for (const part of parts) {
      const call = part.functionCall;
      const query = searchText(call);
      if (!query || typeof call.id !== 'string' || !call.id) continue;
      const key = fingerprint(scope, call.id, query);
      if (!calls.has(key)) calls.set(key, { expires: Date.now() + PENDING_MS });
      if (calls.size > MAX_CALLS) calls.delete(calls.keys().next().value);
    }
  }

  // Replayed history contains the host's original error. Share an in-flight
  // request and reuse its result without repeating the search or its cost.
  async function recover(contents) {
    if (!calls.size || !Array.isArray(contents)) return;
    for (const { result, id, query } of searchResults(contents)) {
      const key = fingerprint(scope, id, query);
      const record = calls.get(key);
      if (!record) continue;
      if (!localSearchMiss(result.response?.error) || (!record.result && record.expires < Date.now())) {
        calls.delete(key);
        continue;
      }
      record.result ??= search(query);
      result.response = { ...await record.result };
    }
  }
  return { emitted, recover };
}

function createNativeWebSearch() {
  const calls = new Map();
  return (envelope, auth, post) => {
    const { request, project, model, requestType } = envelope;
    const session = request?.sessionId || extractConversationId(envelope);
    if (!/^Bearer \S+$/i.test(auth) || !project || typeof project !== 'string' ||
        typeof session !== 'string' || !session || requestType === 'checkpoint') return;
    const scope = fingerprint(auth, project, session, request?.labels?.trajectory_id, model);
    const config = request?.toolConfig?.functionCallingConfig;
    const allowed = config?.allowedFunctionNames;
    const offered = config?.mode !== 'NONE' && (!allowed?.length || allowed.includes('search_web')) &&
      declaredToolNames(request).has('search_web');
    if (!offered && !calls.size) return;
    return connection => searchTurn(calls, fingerprint(scope, connection), offered, searchForTurn(post, project));
  };
}

module.exports = { createNativeWebSearch, SEARCH_REQUIRES_GOOGLE };
