'use strict';

function matchToolResults(calls, results) {
  const callsById = Map.groupBy(calls.filter(call => call.hostId), call => call.hostId);
  const resultsById = Map.groupBy(results.filter(result => result.id), result => result.id);
  const available = new Set(calls.filter(call => !call.hostId ||
    (callsById.get(call.hostId).length === 1 && !resultsById.has(call.hostId))));
  const matches = new Array(results.length);
  for (const [index, result] of results.entries()) {
    const candidates = callsById.get(result.id);
    if (candidates?.length !== 1 || resultsById.get(result.id).length !== 1) continue;
    if (!result.name || result.name === candidates[0].name) matches[index] = candidates[0];
  }
  // Reserve explicit and duplicate IDs before matching by name. An identified result may
  // match a call whose ID is absent only when that name determines the pair uniquely.
  for (const hasId of [true, false]) {
    const byName = new Map();
    for (const [index, result] of results.entries()) {
      if (matches[index] || Boolean(result.id) !== hasId) continue;
      if (hasId && callsById.has(result.id)) continue;
      const positions = byName.get(result.name) ?? [];
      positions.push(index);
      byName.set(result.name, positions);
    }
    const candidates = Map.groupBy([...available].filter(call => !hasId || !call.hostId), call => call.name);
    for (const [name, positions] of byName) {
      const group = candidates.get(name) ?? [];
      const [index] = positions;
      const uniqueId = !hasId || resultsById.get(results[index].id).length === 1;
      if (positions.length === 1 && group.length === 1 && uniqueId) matches[index] = group[0];
      // Competing explicit IDs leave these calls unresolved. Do not give them to
      // an unlabeled result in the next pass simply because its result was unique.
      for (const call of group) available.delete(call);
    }
  }
  return matches;
}

module.exports = { matchToolResults };
