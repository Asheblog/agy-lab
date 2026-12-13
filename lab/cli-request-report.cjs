'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const { redactStoredShape } = require('./inventory-shape.cjs');

const SUMMARY = 'cloud-request-inventory.json';
const CALLS = 'external-calls.jsonl';

function readObject(text, location) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${location}的 JSON 格式无效。`, { cause: error });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${location}必须是 JSON 对象。`);
  }
  return value;
}

async function openCalls(directory, limit) {
  try {
    return await fs.open(path.join(directory, CALLS), 'r');
  } catch (error) {
    if (error.code !== 'ENOENT' || limit !== undefined) throw error;
    // Earlier runs had no call file if they only made Google requests.
  }
}

async function* readCalls(run, limit) {
  if (limit === 0) return;
  const file = await openCalls(run.directory, limit);
  if (!file) return;
  try {
    const { size } = await file.stat();
    const end = limit ?? size;
    if (end > size) throw new Error('外部调用明细短于请求清单记录的大小。');
    if (end === 0) return;

    let pending = '';
    let line = 0;
    for await (const chunk of file.createReadStream({ encoding: 'utf8', end: end - 1, autoClose: false })) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const text of lines) yield readObject(text, `外部调用明细第 ${++line} 行`);
    }
    if (!pending) return;
    if (limit !== undefined) throw new Error('请求清单记录的末条外部调用明细不完整。');
    // A pre-upgrade writer may still be appending its last line as we take its snapshot.
    try {
      yield readObject(pending, `外部调用明细第 ${++line} 行`);
    } catch (error) {
      if (run.active === false || !(error.cause instanceof SyntaxError)) throw error;
    }
  } finally {
    await file.close();
  }
}

async function* snapshotCalls(run, bytes, updatedAt) {
  const calls = readCalls(run, bytes);
  if (bytes !== undefined || run.active === false) {
    yield* calls;
    return;
  }
  // Older writers append a call and its prefix definitions before publishing the summary.
  // The singleton log can even belong to the next run while its first summary is pending.
  const variants = [];
  for await (const call of calls) {
    if (call.variant) {
      variants.push(call);
      continue;
    }
    if (call.at && call.at > updatedAt) return;
    yield* variants;
    variants.length = 0;
    yield call;
  }
}

async function* writeRun(run) {
  try {
    const summaryPath = path.join(run.directory, SUMMARY);
    const summary = readObject(await fs.readFile(summaryPath, 'utf8'), '请求清单');
    const { updatedAt, requests, externalCallsBytes, externalCallsIncomplete } = summary;
    if (typeof updatedAt !== 'string' || !Array.isArray(requests)) throw new Error('请求清单缺少时间或请求列表。');
    if (externalCallsBytes !== undefined && (!Number.isSafeInteger(externalCallsBytes) || externalCallsBytes < 0)) {
      throw new Error('请求清单记录的外部调用明细大小无效。');
    }

    for (const request of requests) {
      for (const key of ['requestShape', 'responseShape']) {
        if (request?.[key]) request[key] = redactStoredShape(request[key]);
      }
    }
    const info = { id: run.id, mode: run.mode, updatedAt, requests,
      ...(externalCallsIncomplete === true && { externalCallsIncomplete: true }) };
    yield JSON.stringify(info, null, 2).slice(0, -2).replace(/^/gm, '    ') + ',\n      "externalCalls": [';
    let separator = '\n        ';
    for await (const call of snapshotCalls(run, externalCallsBytes, updatedAt)) {
      yield separator + JSON.stringify(call);
      separator = ',\n        ';
    }
    yield '\n      ]\n    }';
  } catch (error) {
    throw new Error(`无法导出请求记录 ${run.id}：${error.message}`, { cause: error });
  }
}

async function* report(runs) {
  yield `{\n  "exportedAt": ${JSON.stringify(new Date().toISOString())},\n  "runs": [\n`;
  for (const [index, run] of runs.entries()) {
    if (index > 0) yield ',\n';
    yield* writeRun(run);
  }
  yield '\n  ]\n}\n';
}

async function writeRequestReport(file, runs) {
  const output = await fs.open(file, 'wx', 0o600);
  try {
    await pipeline(report(runs), output.createWriteStream());
  } catch (error) {
    try {
      await fs.unlink(file);
    } catch (cleanupError) {
      throw new Error(`${error.message}；无法移除未写完的报告：${cleanupError.message}`, { cause: error });
    }
    throw error;
  }
}

module.exports = { writeRequestReport };
