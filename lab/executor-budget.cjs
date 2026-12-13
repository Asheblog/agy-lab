'use strict';

// An automatic checkpoint replaces history for *both* roles. Keep the executor's
// native checkpoint outside the supported 8K–10M range. Carry the real window in
// the low bits so historical usage can be decoded even after settings change.
// The Gemini local handoff has eight decimal digits including the output reserve.
function agyLabExecutorBudget(tokens, encode = false) {
  const offset = 0x1000000;
  if (encode) return offset + tokens;
  return tokens >= offset + 8000 && tokens <= offset + 10000000 ? tokens - offset : tokens;
}

module.exports = { agyLabExecutorBudget };
