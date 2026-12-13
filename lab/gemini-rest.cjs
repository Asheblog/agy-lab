'use strict';

const { timingSafeEqual } = require('node:crypto');
const { readBody, MAX_REQUEST_BODY } = require('./http-body.cjs');
const { geminiConversationId } = require('./gemini-session.cjs');
const { LOCAL_SEARCH_HINT, prepareLocalTools } = require('./native-web-search.cjs');
const { resolveVariant, variantsFor } = require('./native-models.cjs');
const { CLI_SIGNATURE_PREFIX, PLACEHOLDER_SIGNATURE } = require('./native-signatures.cjs');

const GEMINI_VERSION_PREFIX = /^\/v1(?:alpha|beta)?\//;
const SEARCH_PATH = /^\/v1(?:alpha|beta)?\/models\/gemini-[a-z0-9.-]+:generateContent$/;
const STREAM_PATH = new RegExp(String.raw`${GEMINI_VERSION_PREFIX.source}models/(?:(?:127\.0\.0\.1|localhost)(?::\d+)?/models/)?(agy-ext-[a-z0-9-]+):streamGenerateContent$`);
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_UINT64 = 2n ** 64n - 1n;

function reply(response, status, message, extraHeaders) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
  response.end(JSON.stringify({ error: { code: status, message } }));
}

function matchesToken(value, token) {
  const incoming = Buffer.from(typeof value === 'string' ? value : '');
  return incoming.length === token.length && timingSafeEqual(incoming, token);
}

function requestStatus(response, streamFailed) {
  if (streamFailed) return 'stream-error';
  if (response.destroyed && !response.writableFinished) return 'aborted';
  return response.statusCode;
}

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function isContent(value) {
  return isObject(value) && Array.isArray(value.parts) && value.parts.every(part =>
    isObject(part) && (part.thoughtSignature === undefined || typeof part.thoughtSignature === 'string'));
}

function isToolGroup(group) {
  return isObject(group) && (group.functionDeclarations === undefined ||
    (Array.isArray(group.functionDeclarations) && group.functionDeclarations.every(isObject)));
}

function requestPath(url, desktop) {
  if (!desktop) return new URL(url, 'http://127.0.0.1').pathname;
  // Match the actual request target without URL normalization of dot segments or absolute URLs.
  const separator = url.indexOf('?');
  if (separator < 0) return url;
  return url.slice(separator + 1) === 'alt=sse' ? url.slice(0, separator) : '';
}

async function readGeneration(request, response, maxRequestBody, desktop) {
  let body;
  try {
    body = await readBody(request, maxRequestBody);
  } catch (error) {
    if (error.code === 'BODY_TOO_LARGE') {
      reply(response, 413, error.message, { connection: 'close' });
      return;
    }
    if (request.aborted || response.destroyed || response.writableEnded) return;
    throw error;
  }
  let generation;
  try {
    generation = JSON.parse(body);
  } catch {
    reply(response, 400, 'Invalid JSON request');
    return;
  }
  if (!isObject(generation) || !Array.isArray(generation.contents) || !generation.contents.every(isContent) ||
      (desktop && generation.systemInstruction !== undefined && !isContent(generation.systemInstruction)) ||
      (desktop && generation.tools !== undefined &&
        (!Array.isArray(generation.tools) || !generation.tools.every(isToolGroup)))) {
    reply(response, 400, 'Invalid Gemini request');
    return;
  }
  return generation;
}

function decodeSignatures(contents, cliReferences) {
  for (const content of contents) {
    content.parts = content.parts.filter(part => {
      if (part.thoughtSignature === undefined) return true;
      // A standalone signature would become an empty, unsupported attachment.
      if (Object.keys(part).every(key => key === 'thoughtSignature' || key === 'thought')) return false;
      const signature = Buffer.from(part.thoughtSignature, 'base64').toString('utf8');
      if (signature === PLACEHOLDER_SIGNATURE || (cliReferences && signature.startsWith(CLI_SIGNATURE_PREFIX))) {
        part.thoughtSignature = signature;
      } else {
        delete part.thoughtSignature;
      }
      return true;
    });
  }
}

function desktopSessionId(value) {
  // The desktop Gemini SDK hashes the trajectory ID to a decimal uint64.
  if (typeof value === 'string' && /^(?:0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= MAX_UINT64) return value;
}

// Both local transports authenticate with a Lab capability. The native route resolves the selected
// provider's own credential and receives only the model ID and parsed request body.
function createGeminiRestHandler({
  route, listConnections, token, appDataDir, inventory, maxRequestBody = MAX_REQUEST_BODY,
}, { desktop = false } = {}) {
  const accessKey = Buffer.from(token);
  const client = desktop ? 'local Gemini' : 'CLI';
  if (!accessKey.length) throw new Error(`${client} access key is required`);

  async function handle(request, response, observed) {
    const { headers } = request;
    const hasAuthorization = desktop
      ? headers.authorization !== undefined || headers['proxy-authorization'] !== undefined || headers.origin !== undefined
      : headers.authorization || headers['proxy-authorization'];
    if (!LOOPBACK.has(request.socket.remoteAddress) || hasAuthorization ||
        !matchesToken(headers['x-goog-api-key'], accessKey)) {
      return reply(response, 401, desktop ? 'Local Gemini access denied' : 'CLI access denied');
    }

    const pathname = requestPath(request.url, desktop);
    if (!desktop && request.method === 'GET' && pathname === '/models') {
      observed.url = '/models';
      const models = listConnections().flatMap(variantsFor)
        .map(({ id, label, contextTokens }) => ({ id, label, contextTokens }));
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ models }));
      return;
    }

    // Older clients may still send a search from a cached tool list. The
    // loopback capability never grants access to a saved Google account.
    if (request.method === 'POST' && SEARCH_PATH.test(request.url)) {
      const generation = await readGeneration(request, response, maxRequestBody, desktop);
      if (!generation) return;
      const tools = generation.tools;
      if (Array.isArray(tools) && tools.length === 1 && isObject(tools[0]?.googleSearch)) {
        observed.url = '/agy-lab-local/web-search';
        const hint = desktop ? 'WebSearch 需要当前会话使用 Google 账号。' : LOCAL_SEARCH_HINT;
        return reply(response, 400, 'AGY_LAB_SEARCH_REQUIRES_GOOGLE ' + hint);
      }
    }

    const match = request.method === 'POST' && STREAM_PATH.exec(pathname);
    if (!match || !resolveVariant(match[1], listConnections())) {
      return reply(response, 404, `Unknown ${client} model or request`);
    }
    const [, model] = match;
    observed.url = `/agy-lab-external/v1beta/models/${model}:streamGenerateContent`;
    observed.model = model;
    const generation = await readGeneration(request, response, maxRequestBody, desktop);
    if (!generation) return;
    if (!desktop) {
      const unavailable = prepareLocalTools(generation);
      if (unavailable) return reply(response, 400, unavailable);
    }
    decodeSignatures(generation.contents, !desktop);
    const conversationId = geminiConversationId(generation.systemInstruction, appDataDir);
    const cacheSessionId = conversationId ?? (desktop ? desktopSessionId(generation.sessionId) : undefined);
    delete generation.sessionId;
    if (desktop) delete generation.labels;
    inventory?.outline(observed.url, generation.contents);
    return route.handle({
      model, request: generation, ...(desktop && conversationId ? { conversationId } : {}),
    }, response, { geminiRest: true, cacheSessionId, cliReferences: !desktop });
  }

  return async function geminiHandler(request, response) {
    const observed = { method: request.method };
    let result;
    let streamFailed = false;
    try {
      result = await handle(request, response, observed);
      streamFailed = result?.failed && response.statusCode === 200;
    } catch (error) {
      streamFailed = response.headersSent;
      if (streamFailed) response.destroy(error);
      else reply(response, 500, `Unable to process ${client} request`);
    }
    if (!inventory || !observed.url) return;
    const { url, model } = observed;
    if (result) inventory.externalCall(url, { ...result, model });
    inventory.record({ ...observed, status: requestStatus(response, streamFailed) });
  };
}

function createDesktopGeminiHandler(options) {
  return createGeminiRestHandler(options, { desktop: true });
}

function isGeminiRestPath(url) {
  return GEMINI_VERSION_PREFIX.test(url);
}

module.exports = { createGeminiRestHandler, createDesktopGeminiHandler, isGeminiRestPath };
