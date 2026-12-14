'use strict';

const { once } = require('node:events');

const KEEPALIVE_INTERVAL_MS = 60_000;

function writeError(response, status, message, geminiRest = false) {
  const body = JSON.stringify({
    error: { code: status, message, status: status === 503 ? 'UNAVAILABLE' : 'FAILED_PRECONDITION' },
  });
  if (!response.headersSent) {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(body);
    return;
  }
  // Cloud Code reads an independent JSON error block. Gemini REST expects an SSE data field.
  response.end((geminiRest ? 'data: ' : '') + body + '\r\n\r\n');
}

// Only Lab's external-model route owns this stream. The host times out both the
// wait for HTTP headers and individual body reads, even while a provider is busy.
function createNativeStream(response, { geminiRest, signatureContext, signal }) {
  let sentChunk = false;
  let sentFinish = false;
  let wroteSinceCheck = false;
  let keepalives = 0;

  function write(block) {
    if (!response.headersSent) {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    }
    return response.write(block);
  }

  function keepAlive() {
    if (wroteSinceCheck) {
      wroteSinceCheck = false;
      return;
    }
    if (response.destroyed || response.writableEnded || response.writableNeedDrain) return;
    try {
      // Both native readers skip empty SSE blocks. Never fabricate a model event
      // or forward upstream comments, credentials or hidden reasoning.
      write('\r\n\r\n');
      keepalives++;
    } catch (error) {
      response.destroy(error);
    }
  }

  const timer = setInterval(keepAlive, KEEPALIVE_INTERVAL_MS);
  timer.unref();
  const stop = () => clearInterval(timer);
  signal.addEventListener('abort', stop, { once: true });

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
    signal.throwIfAborted();
    const payload = geminiRest ? chunk : { response: chunk };
    const ready = write(`data: ${JSON.stringify(payload)}\r\n\r\n`);
    wroteSinceCheck = true;
    sentChunk = true;
    sentFinish ||= Boolean(chunk.candidates?.some(candidate => candidate.finishReason));
    if (!ready) await once(response, 'drain', { signal });
  }

  return {
    forward,
    // A heartbeat commits HTTP 200 but does not change either retry budget.
    canRetryStream: () => !sentChunk,
    canSuggestHostRetry: () => sentChunk && !sentFinish,
    close() {
      stop();
      signal.removeEventListener('abort', stop);
      return keepalives;
    },
  };
}

module.exports = { createNativeStream, writeError };
