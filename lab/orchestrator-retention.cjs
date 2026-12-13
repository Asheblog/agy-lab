'use strict';

const PREFIX = 'agy-lab.orchestratorPick.';
const LEGACY = 'agy-lab.orchestratorPicks';
const LIMIT = 500;

// Called inside the storage writer's serialized read/modify/write. Only Lab's
// per-conversation choices participate. No renderer can delete from a stale view.
function retainPicks(items, changes) {
  const incoming = Object.keys(changes).filter(key => key.startsWith(PREFIX));
  if (!incoming.length) return changes;
  const legacy = new Set();
  if (items[LEGACY]) {
    try {
      const rows = JSON.parse(items[LEGACY]);
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (Array.isArray(row) && typeof row[0] === 'string' && row[0]) legacy.add(PREFIX + row[0]);
        }
      }
    } catch { /* The renderer reports unreadable legacy records. */ }
  }
  const dates = new Map([...legacy].map(key => [key, 0]));
  function collect(key, raw) {
    dates.delete(key);
    if (raw === null || raw === 'null') return;
    try {
      const record = JSON.parse(raw);
      if (Array.isArray(record) && Number.isSafeInteger(record[1])) dates.set(key, record[1]);
    } catch { /* A damaged selection must be reselected, never evicted as a valid one. */ }
  }
  for (const key of Object.keys(items)) {
    if (key.startsWith(PREFIX)) collect(key, items[key]);
  }
  for (const key of incoming) collect(key, changes[key]);
  if (dates.size <= LIMIT) return changes;
  const trimmed = { ...changes };
  const oldest = [...dates].sort((a, b) => a[1] - b[1]).slice(0, dates.size - LIMIT);
  for (const [key] of oldest) trimmed[key] = legacy.has(key) ? 'null' : null;
  return trimmed;
}

module.exports = { retainPicks };
