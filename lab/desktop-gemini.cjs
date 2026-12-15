'use strict';

const { randomBytes } = require('node:crypto');
const { createDesktopGeminiHandler, isGeminiRestPath } = require('./gemini-rest.cjs');
const { placeholderNumber } = require('./native-model-slots.cjs');

// Only the desktop's secondary, custom-model client uses these two variables.
// The primary client keeps its native saved Gemini key and Google endpoint.
function desktopGemini({ route, slotTable, listConnections, appDataDir }) {
  const token = randomBytes(32).toString('hex');
  return {
    environment(url) {
      return { AGY_LAB_GM_KEY: token, AGY_LAB_GEMINI_API_URL: url };
    },
    owns(request) {
      return isGeminiRestPath(request.url) || request.headers['x-goog-api-key'] === token;
    },
    handler(inventory) {
      return createDesktopGeminiHandler({ route, listConnections, appDataDir, token, inventory });
    },
    models(planners = []) {
      // Use the exact same slots, labels, visibility and effort groups as Cloud Code.
      const models = Object.create(null);
      const reserved = [];
      for (const { id, model, maxTokens, maxOutputTokens } of planners) {
        // A native row can have an enum without a usable or unique model ID.
        if (Number.isSafeInteger(model)) reserved.push(placeholderNumber(model));
        if (typeof id !== 'string' || !id || id.startsWith('agy-ext-') || id === 'gemini-pro-orchestrator-lab') continue;
        const entry = {};
        if (Number.isSafeInteger(maxTokens)) {
          entry.maxTokens = maxTokens;
          entry.maxOutputTokens = Number.isSafeInteger(maxOutputTokens) ? maxOutputTokens : 0;
        }
        models[id] = entry;
      }
      if (reserved.length) slotTable.assign([], reserved);
      const catalogue = route.rewriteCatalogue({ models, agentModelSorts: [{ groups: [] }] });
      const [visible, ...hidden] = catalogue.agentModelSorts[0].groups;
      const ids = visible?.modelIds ?? [];
      const roleIds = hidden.flatMap(group => group.modelIds);
      // Reserve the picker row after real connections. Never send this enum to a provider.
      const row = 'gemini-pro-orchestrator-lab';
      const slot = slotTable.assign([row], [])[row];
      return {
        orchestrator: { id: row, model: slot ? `MODEL_PLACEHOLDER_M${slot}` : undefined },
        roleModels: roleIds.map(id => ({ id, ...catalogue.models[id] })),
        models: ids.map(id => ({ id, ...catalogue.models[id] })),
        groupedModels: catalogue.groupedModels ?? {},
      };
    },
  };
}

module.exports = { desktopGemini };
