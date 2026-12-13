'use strict';

function hasStrippedToolIds(request) {
  for (const content of request.contents || []) {
    for (const part of content.parts || []) {
      if (part.functionCall && !part.functionCall.id) return true;
      if (part.functionResponse && !part.functionResponse.id) return true;
    }
  }
  return false;
}

function matchToolResults(calls, results) {
  const available = new Set(calls);
  const callsWithIds = calls.filter(call => call.hostId);
  const identified = new Map(callsWithIds.map(call => [call.hostId, call]));
  const matches = new Array(results.length);
  const noMatch = 'A tool result has no matching call in the conversation';
  const ambiguous = 'The conversation has ambiguous tool results with missing or duplicate call IDs';
  if (identified.size !== callsWithIds.length) throw new Error(ambiguous);
  for (const [index, result] of results.entries()) {
    const call = identified.get(result.id);
    if (!call) continue;
    if (!available.delete(call)) throw new Error(ambiguous);
    matches[index] = call;
  }
  // Resolve partially identified results before unlabeled ones. A known
  // result ID can only fall back to a call whose ID was removed by the host.
  for (const hasId of [true, false]) {
    for (const [index, result] of results.entries()) {
      if (matches[index] || Boolean(result.id) !== hasId) continue;
      const candidates = [...available].filter(call => (!hasId || !call.hostId) && call.name === result.name);
      if (candidates.length !== 1) throw new Error(candidates.length ? ambiguous : noMatch);
      const [call] = candidates;
      available.delete(call);
      matches[index] = call;
    }
  }
  return matches;
}

module.exports = { hasStrippedToolIds, matchToolResults };
