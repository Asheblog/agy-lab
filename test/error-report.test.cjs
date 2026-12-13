'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { conversationGroupId, redactErrorText, formatErrorReport } = require('../lab/error-report.cjs');
const { withProviderDetails } = require('../lab/model-provider-error.cjs');

test('hides data URL contents without losing the media type on repeated redaction', () => {
  const message = 'Rejected (data:image/png;base64,Zml4dHVyZQ==) and "data:text/plain;charset=utf-8,hello%20world".';
  const expected = 'Rejected (data:image/png;base64,[已隐去]) and "data:text/plain;charset=utf-8,[已隐去]".';
  assert.equal(redactErrorText(message), expected);
  assert.equal(redactErrorText(expected), expected);
});

test('redacts attached image data echoed in an upstream error message', () => {
  const error = withProviderDetails(new Error('Request failed'), { status: 400, headers: new Headers() }, {
    error: { message: 'Unsupported image data:image/png;base64,Zml4dHVyZQ== in the request' },
  });
  assert.equal(error.message, 'Request failed · HTTP 400 · Unsupported image data:image/png;base64,[已隐去] in the request');
});

test('formats the current model error with its exact cause and separates export and occurrence times', () => {
  const report = formatErrorReport([{
    conversationId: 'host-project.chat:alpha_1',
    errorCode: 'RESOURCE_EXHAUSTED',
    userErrorMessage: '请求失败，请稍后重试。',
    shortError: '请求失败，请稍后重试。',
    fullError: 'Google HTTP 429: Per-minute quota exceeded\nRequest ID: req_example_7\nCaused by: rate_limit_exceeded',
    model: 'Neon',
    trajectoryId: '1de17f44-240f-4abc-9ba8-0be139eb1234',
    stepIndex: 0,
    occurredAt: '2026-12-01T11:00:00-05:00',
  }], { exportedAt: new Date('2026-12-01T16:05:00Z'), appVersion: '0.8.1', platform: 'darwin' });

  assert.match(report, /导出时间：2026-12-01T16:05:00.000Z\n应用版本：0.8.1\n平台：darwin/);
  assert.match(report, /会话 ID：host-project\.chat:alpha_1\n\n出错时间：2026-12-01T16:00:00.000Z\n步骤记录的模型：Neon/);
  assert.match(report, /轨迹 ID：1de17f44-240f-4abc-9ba8-0be139eb1234\n步骤编号：0\n错误码：RESOURCE_EXHAUSTED/);
  assert.match(report, /Google HTTP 429: Per-minute quota exceeded\nRequest ID: req_example_7\nCaused by: rate_limit_exceeded/);
  assert.equal(report.match(/请求失败，请稍后重试。/g).length, 1);
});

test('ignores empty error records and omits unknown fields', () => {
  assert.equal(formatErrorReport([]), '');
  assert.equal(formatErrorReport([{ conversationId: 'native:case', model: 'gpt-6',
    fullError: 'Response body: <html>Unauthenticated</html>' }]), '');

  const report = formatErrorReport([{
    conversationId: 'native:case',
    shortError: 'stream ended before finishing',
    trajectoryId: 'native:case',
    observedAt: '2026-12-01T16:05:00Z',
  }]);
  assert.match(report, /stream ended before finishing/);
  assert.match(report, /首次记录时间：2026-12-01T16:05:00.000Z/);
  assert.doesNotMatch(report, /轨迹 ID|子会话 ID|出错时间|会话更新时间/);
});

test('groups main and child errors by native conversation IDs in one report', () => {
  const rootError = { conversationId: 'main:alpha', fullError: 'Quota reached' };
  const otherError = { conversationId: 'main.alpha', fullError: 'Connection refused' };
  const childError = {
    conversationId: 'child.alpha.1',
    parentConversationId: 'intermediate.alpha',
    rootConversationId: 'main:alpha',
    occurredAt: '2026-12-01T16:04:00Z',
    timeSource: 'summary',
    fullError: 'Stream interrupted',
  };
  const parentError = {
    conversationId: 'child.alpha.2',
    parentConversationId: 'main:alpha',
    fullError: 'Invalid tool schema',
  };
  const report = formatErrorReport([rootError, otherError, childError, parentError]);

  assert.equal(conversationGroupId(rootError), 'main:alpha');
  assert.equal(conversationGroupId(childError), 'main:alpha');
  assert.equal(conversationGroupId(parentError), 'main:alpha');
  assert.deepEqual(report.match(/^会话 ID：.+$/gm), ['会话 ID：main:alpha', '会话 ID：main.alpha']);
  assert.equal(report.match(/Antigravity Lab 错误报告/g).length, 1);
  assert.match(report, /Quota reached[\s\S]+会话更新时间：2026-12-01T16:04:00.000Z\n子会话 ID：child.alpha.1[\s\S]+Stream interrupted/);
  assert.match(report, /子会话 ID：child.alpha.2[\s\S]+Invalid tool schema[\s\S]+会话 ID：main.alpha[\s\S]+Connection refused/);
  assert.doesNotMatch(report, /出错时间/);
});

test('retains useful diagnostic text while removing credentials and the echoed request', () => {
  const diagnostics = [
    'ChatGPT HTTP 400 (invalid_parameter), request_id=req_specific_example',
    'Unsupported parameter "max_output_tokens"; model can accept max_tokens',
    'Authorization: Bearer synthetic-test-bearer',
    'Upstream said: incorrect API key provided: sk-test-only-oai-placeholder',
    'Google OAuth credential ya29.test-only-google-placeholder',
    'Cookie: proxy=synthetic-test-cookie; route=dummy',
    'Password="synthetic test password"',
    'Account: fictional@example.test',
    'Connection: https://synthetic-user:synthetic-password@example.test/v1/responses?X-Amz-Signature=secret-query#oauth-fragment',
    'Local connection: http://[::1]:3030/gateway?access_token=local-secret-query',
    'Request body: {',
    '  "messages": "private conversation text only in this synthetic test",',
    '  "headers": { "X-Custom-Header": "private synthetic header" }',
    '}',
  ].join('\r\n');
  const sanitized = redactErrorText(diagnostics);

  assert.match(sanitized, /HTTP 400 \(invalid_parameter\), request_id=req_specific_example/);
  assert.match(sanitized, /Unsupported parameter "max_output_tokens"/);
  assert.match(sanitized, /https:\/\/example.test\/v1\/responses/);
  assert.match(sanitized, /http:\/\/\[::1\]:3030\/gateway/);
  assert.match(sanitized, /已隐去原始内容/);
  assert.doesNotMatch(sanitized, /test-bearer|sk-test-only|ya29\.|test-only-google|test-cookie|test password|fictional@|synthetic-user|synthetic-password|secret-query|oauth-fragment|private conversation|private synthetic header/);
  assert.equal(redactErrorText(sanitized), sanitized);
});

test('omits inline bodies and HTML, and bounds long summaries', () => {
  assert.equal(redactErrorText('HTTP 502: <html><body>private detail</body></html>'),
    'HTTP 502:\n[已隐去原始内容]');
  assert.equal(redactErrorText('Provider failed: {"messages":["private text"]}'),
    'Provider failed:\n[已隐去原始内容]');
  assert.equal(redactErrorText('Bad value for input: "private text"'),
    'Bad value for input:\n[已隐去原始内容]');

  const longError = redactErrorText('Connection reset. '.repeat(5_000));
  assert.ok(longError.length <= 6_000);
  assert.match(longError, /内容已截断/);
});

test('retains only diagnostic fields from a standalone or appended JSON error', () => {
  const google = '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota reached","details":[{"metadata":{"messages":["private prompt"]}}]}}';
  const official = redactErrorText('HTTP 429: ' + google);
  assert.match(official, /HTTP 429:\n错误码：429\n状态：RESOURCE_EXHAUSTED\nQuota reached/);
  assert.doesNotMatch(official, /private prompt|metadata/);

  const compatible = JSON.stringify({
    request_id: 'req_example_429',
    error: {
      code: 'invalid_api_key',
      message: 'Service rejected Bearer synthetic-test-bearer',
      headers: { 'x-custom': 'private header' },
      request: { messages: ['private prompt'] },
    },
  });
  const report = formatErrorReport([{ conversationId: 'local:compatible', fullError: compatible }]);
  assert.match(report, /错误码：invalid_api_key\n请求编号：req_example_429\nService rejected \[已隐去\]/);
  assert.doesNotMatch(report, /synthetic-test-bearer|private header|private prompt/);
});

test('retains subscription diagnostics after native Sherlog headers', () => {
  const error = {
    code: 400,
    status: 'FAILED_PRECONDITION',
    message: '模型回复提前结束 · HTTP 200 · format=SSE · last_event=response.created · end=EOF',
    details: { input: 'synthetic-request-body' },
  };
  const wrapped = [
    'Error: HTTP 400 Bad Request',
    'Sherlog:',
    'TraceID: 0x',
    'Headers: ' + JSON.stringify({ 'Content-Type': ['application/json; charset=utf-8'], 'X-Custom': ['synthetic-header'] }),
    '',
    JSON.stringify({ error }, null, 2),
  ].join('\r\n');

  const report = formatErrorReport([{ conversationId: 'native:case', fullError: wrapped }]);
  assert.match(report, /HTTP 400 Bad Request[\s\S]+错误码：400\n状态：FAILED_PRECONDITION\n模型回复提前结束 · HTTP 200 · format=SSE · last_event=response\.created · end=EOF/);
  assert.doesNotMatch(report, /X-Custom|synthetic-header|synthetic-request-body|Content-Type/);
  assert.equal(redactErrorText(redactErrorText(wrapped)), redactErrorText(wrapped));
});

test('does not extract nested or embedded error objects from Sherlog response bodies', () => {
  const prefix = 'Error: HTTP 400 Bad Request\nSherlog:\nTraceID: 0x\nHeaders: {}\n';
  const unrelated = JSON.stringify({ error: { code: 400, message: 'synthetic-body-content' } });

  for (const body of [
    JSON.stringify({ input: JSON.parse(unrelated) }),
    '<html><body>' + unrelated + '</body></html>',
    'Request body: ' + unrelated,
  ]) {
    const report = formatErrorReport([{ conversationId: 'native:case', fullError: prefix + body }]);
    assert.match(report, /HTTP 400 Bad Request[\s\S]+已隐去原始内容/);
    assert.doesNotMatch(report, /synthetic-body-content|Headers:/);
  }
});

test('redacts unquoted payload lines on export and keeps request identifiers and ordinary prose', () => {
  for (const label of ['Prompt', 'Tool output', 'tool_result', 'Messages', 'Contents', 'Input']) {
    const fullError = 'HTTP 400 request_id=req_fixture\r\n  ' + label + ': private body\r\nprivate continuation';
    const clean = redactErrorText(fullError);
    assert.equal(redactErrorText(clean), clean);
    const report = formatErrorReport([{ conversationId: 'legacy', fullError }]);
    assert.match(report, /HTTP 400 request_id=req_fixture/);
    assert.doesNotMatch(report, /private/);
    assert.doesNotMatch(redactErrorText(JSON.stringify({ error: { message: fullError } })), /private/);
  }
  assert.equal(redactErrorText('Invalid input: expected an array'), 'Invalid input: expected an array');
});
