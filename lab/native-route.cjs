'use strict';

// Serves language-server generation requests for external models. The request is rebuilt
// from the inner Gemini-format body only: the Cloud Code wrapper (project, labels, user agent)
// and every incoming header are dropped, and the provider is called with its own credential.
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { MODEL_PREFIX, injectCatalogue, resolveVariant } = require('./native-models.cjs');
const { prefixShape, digest } = require('./prefix-shape.cjs');
const { usesResponses, isOfficialOpenAI } = require('./reasoning.cjs');
const { screenReply } = require('./unoffered-tools.cjs');
const { hasStrippedToolIds } = require('./tool-history.cjs');
const { modelFailureMessage } = require('./model-provider-error.cjs');
const { requestServiceTier } = require('./subscription-speed.cjs');
const { LIMIT_EXCEEDED_CODES } = require('./chatgpt-quota.cjs');
const { cacheSample } = require('./provider-usage.cjs');
const { extractConversationId, declaredToolNames } = require('./external-activity.cjs');
const { ExecutorWindows } = require('./executor-window.cjs');
const { normalizeBaseUrl } = require('./provider-wire.cjs');

const MAX_HOST_STREAM_RETRIES = 2;
const HOST_RETRY_WINDOW_MS = 120_000;
const MAX_TRACKED_RETRY_KEYS = 256;

function errorBody(status, message, grpcStatus = 'FAILED_PRECONDITION') {
  return JSON.stringify({ error: { code: status, message, status: grpcStatus } });
}

function writeError(response, status, message) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(errorBody(status, message));
}

// Public slots can outlive an account or endpoint change. Scope private state to
// the resolved provider while keeping subscription state stable across token refreshes.
function connectionScope(connection) {
  if (connection.authType === 'siwc') {
    return connection.siwcAccountId ? `siwc:${connection.id}:${connection.siwcAccountId}` : connection.id;
  }
  const identity = [connection.id, normalizeBaseUrl(connection.baseUrl), connection.model, connection.apiKey || ''];
  return `api:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

function addReportedUsage(result, usage) {
  if (!usage) return;
  result.usageReports++;
  if (result.subscription) {
    (result.attemptUsage ??= []).push({
      attempt: result.postAttempts, generation: result.generations,
      promptTokens: usage.promptTokenCount, cachedTokens: usage.cachedContentTokenCount,
      outputTokens: usage.outputTokenCount, reasoningTokens: usage.thoughtsTokenCount,
    });
  }
  const totals = result.usage ??= {};
  for (const [field, value] of Object.entries(usage)) {
    if (Number.isFinite(value)) totals[field] = (totals[field] ?? 0) + value;
  }
  const sample = cacheSample(usage);
  if (sample) {
    result.cacheUsage.promptTokens += sample.promptTokens;
    result.cacheUsage.cachedTokens += sample.cachedTokens;
  }
}

async function generateWithOfferedTools(generate, options, offered, forward, result) {
  // Each correction replays the conversation and can consume subscription quota.
  const maxGenerations = options.connection.authType === 'siwc' ? 2 : 3;
  let request = options.request;
  let forwarded = false;
  for (;;) {
    options.signal.throwIfAborted();
    let reply = screenReply(offered);
    let usage, cacheWriteTokens;
    const flushAttemptUsage = () => {
      addReportedUsage(result, usage);
      if (Number.isFinite(cacheWriteTokens)) {
        result.cacheWriteTokens = (result.cacheWriteTokens ?? 0) + cacheWriteTokens;
      }
      usage = undefined;
      cacheWriteTokens = undefined;
    };
    result.generations++;
    try {
      const outcome = await generate({
        ...options, request,
        canRetryStream: () => !forwarded,
        onPost: () => {
          flushAttemptUsage();
          result.postAttempts++;
          // A failed attempt may have held an unoffered tool call without forwarding it.
          if (reply.rejected.length || reply.dropped) reply = screenReply(offered);
        },
        onTransportFailure: ({ stage, elapsedMs, code, syscall, httpStatus, retry }) => {
          (result.transportFailures ??= []).push({
            attempt: result.postAttempts || undefined, stage, elapsedMs, code, syscall, httpStatus, retry,
          });
        },
        onUsage: (report, written) => {
          usage = report;
          options.cache.executorWindow?.report(report);
          cacheWriteTokens = written;
        },
        onChunk: async chunk => {
          const screened = reply.screen(chunk);
          if (!screened) return;
          forwarded = true;
          await forward(screened);
        },
      });
      if (outcome?.serviceTier) result.serviceTier = outcome.serviceTier;
      if (outcome?.recoveredTerminal) result.recoveredTerminal = true;
      if (outcome?.recoveredToolCalls) {
        result.recoveredToolCalls = (result.recoveredToolCalls ?? 0) + outcome.recoveredToolCalls;
      }
    } finally {
      // Stream usage is cumulative within a POST; count its last report once.
      flushAttemptUsage();
    }
    const unoffered = reply.rejected.length + reply.dropped;
    if (unoffered) result.unofferedCalls = (result.unofferedCalls || 0) + unoffered;
    if (!reply.rejected.length) return;
    if (result.generations >= maxGenerations) throw new Error('模型多次调用本轮未提供的工具，已停止自动续写。');
    request = reply.continued(request);
  }
}

// Sends a stable tool list and system prompt, stating changes after the history. The official
// OpenAI Responses API limits the callable tools with `allowed_tools`; other providers are
// told which tools are unavailable, and `offered` lets the route screen calls to them.
// The subscription isolates tool definitions per session and uses local tool checks.
async function cacheFor(connection, request, effort, stability, scope, requestType) {
  const { connectionId, stabilityId, sessionId } = scope;
  const key = `agy-lab-${digest(connectionId, connection.model)}`;
  // Some providers route a conversation's calls to one cache only by a session header
  // (`provider-wire.clientHeaders`); the prompt cache key alone lands them on random servers.
  const session = sessionId ? `agy-lab-${digest(connectionId, connection.model, sessionId)}` : undefined;
  const plain = { request, cache: { key, session } };
  if (!stability) return plain;
  const subscription = connection.authType === 'siwc';
  const serverLimitsTools = !subscription && isOfficialOpenAI(connection) && usesResponses(connection, request, effort);
  // A request without tools would be handed the whole list with nothing to restrict it,
  // unless a warm checkpoint reuses the active session's tool table with mode NONE.
  if (!serverLimitsTools && !request.tools?.length && requestType !== 'checkpoint') return plain;
  const stable = await stability.apply(stabilityId, request, {
    sessionId, requestType, describeUnavailable: !serverLimitsTools, sessionOnly: subscription,
  });
  if (!stable.allowedTools) return plain;
  return {
    request: stable.request,
    cache: { key, session, allowedTools: serverLimitsTools ? stable.allowedTools : undefined,
      historyUpdates: stable.historyUpdates },
    offered: stable.offered,
    diagnostics: stable.diagnostics,
  };
}

function createNativeRoute({
  listConnections, getConnection, generate, slotTable, signatures, stability,
  onCatalogueSkipped, activity, onSiwcGeneration, includeOrchestratorExec = false,
}) {
  const hostStreamRetries = new Map();
  const executorWindows = includeOrchestratorExec ? new ExecutorWindows() : undefined;
  const strippedToolIdSessions = new Set();
  function tracksStrippedToolIds(sessionId, request, requestType) {
    const calling = request.toolConfig?.functionCallingConfig;
    if (!sessionId) return false;
    const known = strippedToolIdSessions.has(sessionId);
    // An auxiliary request can carry a reduced copy of the history. Responses still
    // checks that copy for missing IDs, but it cannot establish a session-wide limit.
    if (requestType === 'checkpoint' || calling?.mode === 'NONE') return known;
    if (!known && !hasStrippedToolIds(request)) return false;
    const tools = declaredToolNames(request);
    if (!tools.size || (calling?.allowedFunctionNames?.length &&
        !calling.allowedFunctionNames.some(name => tools.has(name)))) return known;
    strippedToolIdSessions.delete(sessionId);
    strippedToolIdSessions.add(sessionId);
    if (strippedToolIdSessions.size > MAX_TRACKED_RETRY_KEYS) {
      strippedToolIdSessions.delete(strippedToolIdSessions.values().next().value);
    }
    return true;
  }

  function allowHostStreamRetry(fingerprint) {
    const now = performance.now();
    for (const [key, record] of hostStreamRetries) {
      if (record.expiresAt <= now) hostStreamRetries.delete(key);
    }
    const record = hostStreamRetries.get(fingerprint);
    if (record) {
      if (record.count >= MAX_HOST_STREAM_RETRIES) return false;
      record.count++;
      return true;
    }
    if (hostStreamRetries.size >= MAX_TRACKED_RETRY_KEYS) return false;
    hostStreamRetries.set(fingerprint, { count: 1, expiresAt: now + HOST_RETRY_WINDOW_MS });
    return true;
  }

  function matches(model) {
    // The host keeps its catalogue until restart. Removed Lab IDs still belong to this route.
    return typeof model === 'string' && model.startsWith(MODEL_PREFIX);
  }

  // Resolves with the provider's token usage and the shape of the cacheable prefix, for diagnosis.
  async function handle(envelope, response, { geminiRest = false, cacheSessionId, cliReferences = geminiRest } = {}) {
    if (response.destroyed || response.writableEnded || response.socket?.destroyed) return;
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) controller.abort();
    });
    let variant, connection, connectionId;
    try {
      variant = resolveVariant(envelope.model, listConnections());
      if (!variant) throw new Error('该模型选项已不可用，请重新选择模型。');
      connection = await getConnection(variant.connectionId, controller.signal);
      connectionId = connectionScope(connection);
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = modelFailureMessage(error, connection?.apiKey);
      writeError(response, 400, variant ? `外部模型 ${variant.label} 无法连接：${reason}` : reason);
      return;
    }
    if (controller.signal.aborted) return;
    const provider = `${connection.model}（${connection.authType === 'siwc' ? 'ChatGPT 订阅' : new URL(connection.baseUrl).host}）`;
    const original = structuredClone(envelope.request || {});
    const sessionId = geminiRest ? cacheSessionId : original.sessionId;
    // CLI and desktop expose different tool sets even when they use the same connection.
    const executor = variant.orchestratorExec && executorWindows;
    const cacheScope = executor ? `executor:${connectionId}` : connectionId;
    const stabilityId = cliReferences ? `cli:${connectionId}` : cacheScope;
    const retryFingerprint = () => digest(stabilityId, connection.model, variant.effort || '',
      variant.serviceTier || '', sessionId || '', original.contents || []);
    let signatureContext, prepared;
    try {
      signatureContext = await signatures.track({
        connectionId, sessionId: cliReferences ? original.sessionId : sessionId, cliReferences,
      }, original.contents);
      prepared = await cacheFor(connection, original, variant.effort, stability,
        { connectionId: cacheScope, stabilityId, sessionId }, envelope.requestType);
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = error instanceof SyntaxError ? '状态文件不是有效的 JSON' : modelFailureMessage(error, connection.apiKey);
      writeError(response, 500, `无法读取本机模型状态：${reason}`);
      return;
    }
    if (controller.signal.aborted) return;
    const { request, offered, diagnostics } = prepared;
    const singleToolCall = tracksStrippedToolIds(sessionId, original, envelope.requestType);
    const cache = { ...prepared.cache, ...(singleToolCall ? { singleToolCall: true } : {}) };
    const lastUpdate = cache.historyUpdates?.at(-1);
    const systemUpdate = lastUpdate?.after === (request.contents?.length ?? 0);
    const result = {
      subscription: connection.authType === 'siwc',
      sessionSingleTool: singleToolCall,
      // A hashed session marker shows whether Orchestrator sub-calls share one conversation key.
      session: sessionId ? digest(sessionId).slice(0, 8) : null,
      providerModel: connection.model,
      reasoningEffort: variant.effort,
      requestType: envelope.requestType,
      // User messages that carry text, which maps each call to the user turn it serves.
      userTurns: (request.contents || []).filter(content => content.role === 'user' &&
        (content.parts || []).some(part => typeof part.text === 'string')).length,
      contentsCount: diagnostics?.contentsCount ?? (original.contents?.length ?? 0),
      ...(diagnostics?.matchedPrefixCount !== undefined ? { matchedPrefixCount: diagnostics.matchedPrefixCount } : {}),
      ...(diagnostics?.stabilityResetReason ? { stabilityResetReason: diagnostics.stabilityResetReason } : {}),
      shape: prefixShape(request),
      systemUpdate,
      ...(systemUpdate ? { systemUpdateBytes: Buffer.byteLength(lastUpdate.text) } : {}),
      requestedServiceTier: requestServiceTier(connection, variant.serviceTier),
      generations: 0, postAttempts: 0, usageReports: 0,
      cacheUsage: { promptTokens: 0, cachedTokens: 0 },
    };
    let terminalForwarded = false;
    async function forward(chunk) {
      for (const candidate of chunk.candidates || []) {
        const parts = candidate.content?.parts || [];
        await signatureContext.conceal(parts);
        if (geminiRest) {
          for (const part of parts) {
            if (part.thoughtSignature) part.thoughtSignature = Buffer.from(part.thoughtSignature).toString('base64');
          }
        }
      }
      controller.signal.throwIfAborted();
      if (!response.headersSent) {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      }
      terminalForwarded ||= Boolean(chunk.candidates?.some(candidate => candidate.finishReason));
      const payload = geminiRest ? chunk : { response: chunk };
      if (!response.write(`data: ${JSON.stringify(payload)}\r\n\r\n`)) {
        await once(response, 'drain', { signal: controller.signal });
      }
    }
    const startedAt = performance.now();
    const conversationId = activity && extractConversationId(envelope);
    if (executor) {
      cache.executorWindow = executor.bind({
        session: cache.session, model: variant.id, limit: variant.contextTokens,
        historyUpdates: cache.historyUpdates, result,
      });
    }
    const liveActivity = conversationId && activity.begin({ conversationId, allowedToolNames: declaredToolNames(original) });
    let responseHeaders;
    let limitHit = false;
    try {
      await generateWithOfferedTools(generate, {
        connection, request, reasoningEffort: variant.effort, serviceTier: variant.serviceTier,
        signal: controller.signal, cache, onPhase: liveActivity?.update,
        onResponseHeaders: headers => { responseHeaders = headers; },
      }, offered, forward, result);
      response.end();
      if (hostStreamRetries.size) hostStreamRetries.delete(retryFingerprint());
    } catch (error) {
      if (LIMIT_EXCEEDED_CODES.has(error?.code)) limitHit = true;
      if (controller.signal.aborted) {
        result.cancelled = true;
        return result;
      }
      result.failed = true;
      const message = `外部模型 ${provider} 调用失败：${modelFailureMessage(error, connection.apiKey)}`;
      if (!response.headersSent) writeError(response, 400, message);
      else {
        // HTTP 200 is already committed. Send a bounded retry hint, never reset the socket.
        const retryable = !terminalForwarded && error?.transientStreamFailure === true && allowHostStreamRetry(retryFingerprint());
        if (retryable) result.hostRetryHint = true;
        const status = retryable ? 503 : 400;
        const grpcStatus = retryable ? 'UNAVAILABLE' : 'FAILED_PRECONDITION';
        // Cloud Code reads its JSON error block outside the SSE data field.
        const prefix = geminiRest ? 'data: ' : '';
        response.end(prefix + errorBody(status, message, grpcStatus) + '\r\n\r\n');
      }
    } finally {
      liveActivity?.end();
      const connectFailures = result.transportFailures?.filter(failure => failure.stage === 'connect').length ?? 0;
      const mightHaveSent = result.postAttempts > connectFailures;
      if (connection.authType === 'siwc' && onSiwcGeneration && (mightHaveSent || result.usage || responseHeaders || limitHit)) {
        try {
          await onSiwcGeneration({
            accountId: connection.siwcAccountId,
            email: connection.siwcAccountEmail,
            usage: result.usage,
            serviceTier: variant.serviceTier,
            headers: responseHeaders,
            limitHit,
          });
        } catch { /* Quota recording must never disrupt model traffic. */ }
      }
      if (result.transportFailures) result.durationMs = Math.round(performance.now() - startedAt);
    }
    return result;
  }

  function rewriteCatalogue(catalogue) {
    const result = injectCatalogue(catalogue, listConnections(), slotTable, { includeOrchestratorExec });
    onCatalogueSkipped?.(result.skipped);
    return result.catalogue;
  }

  return { matches, handle, rewriteCatalogue, modelPrefix: MODEL_PREFIX };
}

module.exports = { createNativeRoute };
