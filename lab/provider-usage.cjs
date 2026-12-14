'use strict';

// Providers can send cumulative snapshots containing different subsets of the fields.
// Keep the provider's total output for accounting; Gemini reports candidates and thoughts separately.
function usageTracker(onUsage) {
  const latest = {};
  const peaks = {};
  return usage => {
    if (!usage) return;
    const fields = {
      promptTokenCount: usage.input_tokens ?? usage.prompt_tokens,
      outputTokenCount: usage.output_tokens ?? usage.completion_tokens,
      totalTokenCount: usage.total_tokens,
      cachedContentTokenCount: usage.input_tokens_details?.cached_tokens ??
        usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens,
      thoughtsTokenCount: usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens,
      cacheWriteTokens: usage.input_tokens_details?.cache_write_tokens,
    };
    let reported = false;
    let advanced = false;
    for (const [key, value] of Object.entries(fields)) {
      if (!Number.isSafeInteger(value) || value < 0) continue;
      // Keep corrections for accounting. Replaying an earlier count cannot extend the wait.
      if (value > (peaks[key] ?? 0)) {
        peaks[key] = value;
        advanced = true;
      }
      latest[key] = value;
      reported = true;
    }
    if (!reported) return;
    const { cacheWriteTokens, ...counts } = latest;
    onUsage?.(counts, cacheWriteTokens);
    const { outputTokenCount, ...gemini } = counts;
    if (outputTokenCount !== undefined) {
      gemini.candidatesTokenCount = Math.max(0, outputTokenCount - (gemini.thoughtsTokenCount ?? 0));
    }
    return { metadata: gemini, cacheWriteTokens, counts, advanced };
  };
}

function cacheSample(usage) {
  if (usage?.promptTokenCount === undefined || usage.cachedContentTokenCount === undefined) return;
  return { promptTokens: usage.promptTokenCount, cachedTokens: usage.cachedContentTokenCount };
}

module.exports = { usageTracker, cacheSample };
