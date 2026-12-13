'use strict';

const { Readable } = require('node:stream');
const { createBrotliDecompress, createGunzip, createInflate } = require('node:zlib');
const { modelOf } = require('./cloud-inventory.cjs');
const { createGenerationBuffer, readGenerationBody, reportSpoolCleanupError } = require('./generation-body.cjs');
const { bodyTooLargeError } = require('./http-body.cjs');

const decoders = new Map([
  ['gzip', createGunzip], ['x-gzip', createGunzip], ['deflate', createInflate], ['br', createBrotliDecompress],
]);

function invalidCompressedGeneration() {
  return Object.assign(new Error('Could not identify the model in the compressed generation request'), {
    code: 'INVALID_COMPRESSED_GENERATION',
  });
}

async function verifyModel(payload) {
  const body = payload.kind === 'file' ? await payload.readBuffer() : payload.body;
  try {
    if (modelOf(JSON.parse(body.toString('utf8'))) === payload.model) return;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw invalidCompressedGeneration();
}

async function readCompressedGeneration(request, encoding, options) {
  const createDecoder = decoders.get(encoding);
  if (!createDecoder) throw Object.assign(new Error('Unsupported generation request content encoding'), {
    code: 'UNSUPPORTED_GENERATION_ENCODING',
  });
  const { external, externalLimit, memoryLimit, spoolDir, sampleLimit } = options;
  const declared = Number(request.headers['content-length']);
  if (declared > externalLimit) throw bodyTooLargeError();
  const wire = createGenerationBuffer({ memoryLimit, spoolDir, declared, limit: externalLimit });
  const decoder = createDecoder();
  let stopped = false;
  let writing;
  const source = Readable.from((async function* capture() {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      if (stopped) return;
      writing = wire.append(chunk);
      await writing;
      writing = undefined;
      yield chunk;
    }
    if (!request.complete) throw Object.assign(new Error('Request aborted'), { code: 'REQUEST_ABORTED' });
  })());
  source.on('error', error => decoder.destroy(error));
  source.pipe(decoder);

  let payload;
  let keepWire = false;
  let keepPayload = false;
  try {
    payload = await readGenerationBody(decoder, { ...options, hardLimit: externalLimit });
    if (!payload.valid || payload.overflowed || !payload.model) throw invalidCompressedGeneration();
    if (external.matches(payload.model)) {
      keepPayload = true;
      return payload;
    }
    if (payload.size <= sampleLimit) await verifyModel(payload);
    const original = wire.finish();
    keepWire = true;
    return { ...original, model: payload.model, valid: true, overflowed: false, compressed: true };
  } catch (error) {
    if (error.code === 'Z_DATA_ERROR' || error.code === 'Z_BUF_ERROR') throw invalidCompressedGeneration();
    throw error;
  } finally {
    stopped = true;
    source.destroy();
    decoder.destroy();
    await writing?.catch(() => {});
    if (!keepWire) await wire.close();
    if (!keepPayload) await payload?.close().catch(reportSpoolCleanupError);
  }
}

module.exports = { readCompressedGeneration };
