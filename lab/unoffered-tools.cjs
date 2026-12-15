'use strict';

// Screen tool calls against this step even when the provider enforces its own tool list.
// Only the stable tool list's existing correction path can ask the model to continue.

const { signatureFor, signatureFrom } = require('./responses-output.cjs');

function unavailableResult(part) {
  const { id, name } = part.functionCall;
  return { functionResponse: { id, name, response: { error: `Tool ${name} is not available at this step.` } } };
}

// Preserves reasoning/message prefixes from dropped leading calls on the next kept call.
function filterOfferedParts(parts, permits) {
  const kept = [];
  let pendingPrefix = [];
  for (const part of parts) {
    if (part.functionCall && !permits(part.functionCall.name)) {
      const metadata = signatureFrom(part.thoughtSignature);
      if (metadata?.prefix.length) pendingPrefix.push(...metadata.prefix);
      continue;
    }
    if (part.functionCall && pendingPrefix.length) {
      const metadata = signatureFrom(part.thoughtSignature);
      if (metadata) {
        kept.push({ ...part, thoughtSignature: signatureFor(metadata.call, [...pendingPrefix, ...metadata.prefix]) });
        pendingPrefix = [];
        continue;
      }
    }
    kept.push(part);
  }
  return kept;
}

// Count only these known calls. The proxy can observe its own decision, not
// the native hook's state or whether the host actually ran an accepted call.
function countPhaseTool(counts, name, allowed) {
  let key;
  if (name === 'enter_plan_mode') key = allowed ? 'enter' : 'blockedEnter';
  else if (name === 'exit_plan_mode') key = allowed ? 'exit' : 'blockedExit';
  else if (name === 'edit_file') key = allowed ? 'edit' : 'blockedEdit';
  else return;
  counts[key] = (counts[key] ?? 0) + 1;
}

// Screens one reply stream. `screen` returns the chunk to forward, or undefined to hold it.
function screenReply(allowed, { mayCorrect = Boolean(allowed), phaseTools } = {}) {
  // Some native requests omit the tool table. Preserve that legacy behavior
  // for ordinary tools, but a phase transition always needs an explicit offer.
  const permits = name => allowed ? allowed.has(name) : name !== 'enter_plan_mode' && name !== 'exit_plan_mode';
  const said = [];
  const rejected = [];
  let dropped = 0;
  let blocked = false;
  return {
    rejected,
    get dropped() { return dropped; },
    get blocked() { return blocked; },
    screen(chunk) {
      if (blocked) return;
      const candidate = chunk.candidates?.[0];
      if (!candidate) return chunk;
      const parts = candidate.content?.parts || [];
      const unoffered = parts.filter(({ functionCall }) => {
        if (!functionCall) return false;
        const accepted = permits(functionCall.name);
        if (phaseTools) countPhaseTool(phaseTools, functionCall.name, accepted);
        return !accepted;
      });
      if (!mayCorrect && !unoffered.length) return chunk;
      const kept = parts.filter(part => !unoffered.includes(part));
      if (!unoffered.length || kept.some(part => part.functionCall)) {
        if (mayCorrect) said.push(...structuredClone(kept.filter(part => !part.functionCall)));
        if (!unoffered.length) return chunk;
        dropped += unoffered.length;
        return { ...chunk, candidates: [{ ...candidate, content: { ...candidate.content, parts: filterOfferedParts(parts, permits) } }] };
      }
      // Chat usage can arrive after the tool finish. Let the provider reader
      // collect it without forwarding any more chunks or allowing a retry.
      if (!mayCorrect) {
        dropped += unoffered.length;
        blocked = true;
        return;
      }
      // Only unoffered calls: the reply goes on after Lab's answer, so its finish is held.
      said.push(...structuredClone(kept));
      rejected.push(...structuredClone(unoffered));
      return undefined;
    },
    // The request that continues the reply after the unoffered calls were answered.
    continued(request) {
      return {
        ...request,
        contents: [
          ...(request.contents || []),
          { role: 'model', parts: [...said, ...rejected] },
          { role: 'user', parts: rejected.map(unavailableResult) },
        ],
      };
    },
  };
}

module.exports = { screenReply };
