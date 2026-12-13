import { cp } from 'node:fs/promises';
import path from 'node:path';
import { agyLabExecutorBudget } from '../lab/executor-budget.cjs';

const STATS_START = '    function SessionStatsDetails({ data }) {';
const STATS_ROOT = "      return h('div', { className: 'flex flex-col pb-0.5', 'data-testid': 'agy-session-stats' },";
const SUBAGENT_START = '      const subItems = options.subagentTelemetry && liveData?.conversationId === currentId()';
const SUBAGENT_END = '      const latestRespModel = ';
const COMPACTION_START = '      const statsCw = liveData?.contextWindow || {};';
const SUBAGENT_RENDER = '        subItems.length > 0 && h(R.Fragment, null,\n          separator(\'subagent-stats-separator\'),';
const STATS_END = '\n    }\n\n    function SpeedIcon({ tps }) {';

function between(src, start, end) {
  const from = src.indexOf(start);
  const to = src.indexOf(end, from + start.length);
  if (from < 0 || to < 0 || src.indexOf(start, from + start.length) >= 0) {
    throw new Error(`Agy Powertools adaptation anchor mismatch (${start.trim()})`);
  }
  return src.slice(from, to);
}

function patchStatsCard(src, replaceOnce) {
  const body = between(src, STATS_START, STATS_END);
  const subagentStats = between(body, SUBAGENT_START, SUBAGENT_END);
  const badge = between(body, COMPACTION_START, STATS_ROOT);
  const subagentMarkup = body.slice(body.indexOf(SUBAGENT_RENDER));
  if (!subagentMarkup.startsWith(SUBAGENT_RENDER) || !subagentMarkup.endsWith(');')) {
    throw new Error('Agy Powertools adaptation anchor mismatch (subagent summary)');
  }
  const components = `    function SubagentStatsSummary({ liveData }) {
      const stats = liveData?.telemetry || {};
${subagentStats}      return ${subagentMarkup.trimStart().slice(0, -2)};
    }

    function renderLabCompactBadge(liveData) {
${badge}      return labCompactBadge;
    }

`;
  let next = replaceOnce(body, subagentStats, '', 'old subagent stats');
  next = replaceOnce(next, badge, '      const labCompactBadge = renderLabCompactBadge(liveData);\n', 'old compaction badge');
  next = replaceOnce(next, subagentMarkup, '        h(SubagentStatsSummary, { liveData }));', 'old stats subagent markup');
  const live = '      const liveData = (data?.conversationId ? stateForConversation(data.conversationId) : null) || data;';
  next = replaceOnce(next, live, `${live}
      if (globalThis.__agyLabManaged && typeof globalThis.__agyLabSpeedCard === 'function' && liveData?.labSpeed) {
        return h(globalThis.__agyLabSpeedCard, {
          key: liveData.conversationId,
          liveData,
          labCompactBadge: renderLabCompactBadge(liveData),
          stepCache: h(ContextDetails, { data: liveData, extrasOnly: true, labSection: 'stepCache' }),
          subagentSummary: h(SubagentStatsSummary, { liveData }),
          subagentContexts: h(ContextDetails, { data: liveData, extrasOnly: true, labSection: 'subagents' }),
          helpers: { h, R, t, uiText, tokens, moneyText, formatLatency, duration, row, k0, ChevronIcon, language: options.language }
        });
      }`, 'Lab stats card');
  return replaceOnce(src, body, components + next, 'SessionStatsDetails');
}

const SPEED_CARD_CSS = `      .agy-lab-model-tabs,.agy-lab-model-tab-scroll{display:flex;flex-wrap:nowrap;align-items:center;gap:3px;min-width:0}
      .agy-lab-model-tabs{margin:2px 8px 6px;padding:3px;border-radius:7px;background:color-mix(in srgb,var(--secondary) 65%,transparent);border:1px solid color-mix(in srgb,var(--border) 65%,transparent)}
      .agy-lab-model-tab-scroll{flex:1;overflow-x:auto;scrollbar-width:thin}
      .agy-lab-model-tab{display:inline-flex;flex:none;align-items:center;gap:3px;padding:3px 6px;border:0;border-radius:5px;background:transparent;color:var(--muted-foreground);font-size:11px;line-height:1.35;cursor:pointer;white-space:nowrap}
      .agy-lab-model-tab-name{max-width:10em;overflow:hidden;text-overflow:ellipsis}
      .agy-lab-model-tab[aria-pressed=true]{background:var(--card,var(--background));color:var(--foreground);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.14)}
      .agy-lab-model-active{width:5px;height:5px;flex:none;border-radius:50%;background:var(--muted-foreground)}
      .agy-lab-model-active[data-active=true]{background:var(--success)}
      .agy-lab-model-overview .agy-lab-button-row{width:100%;padding:5px 8px;text-align:left;border:0;border-radius:5px;cursor:pointer}
      @media (hover:hover){.agy-lab-model-tab:hover,.agy-lab-button-row:hover{color:var(--foreground);background:color-mix(in srgb,var(--foreground) 6%,transparent)}}
      .agy-lab-model-tabs button:focus-visible,.agy-lab-button-row:focus-visible,.agy-lab-gauge:focus-visible,.agy-lab-speed-plot:focus-visible{outline:1px solid var(--primary);outline-offset:-1px}
      .agy-lab-model-context{display:flex;align-items:center;gap:5px;font-size:10px;white-space:nowrap}
      .agy-lab-model-track{display:block;height:2px;border-radius:2px;background:var(--border);overflow:hidden}
      .agy-lab-model-context .agy-lab-model-track{flex:0 1 40px;min-width:12px}
      .agy-lab-model-track>span{display:block;height:100%;border-radius:inherit}
      .agy-lab-context-detail-bar{margin:1px 8px 3px}
      .agy-lab-call-list{max-height:10rem;overflow-y:auto;padding-bottom:3px}
      [data-testid=agy-session-stats]{--agy-lab-chart:#0a84ff}
      .agy-lab-gauges{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin:0 8px 6px}
      .agy-lab-gauge{display:grid;place-items:center;gap:2px;padding:3px 0 4px;border:1px solid color-mix(in srgb,var(--border) 65%,transparent);border-radius:7px;font-size:11px;font-variant-numeric:tabular-nums}
      .agy-lab-gauge-graphic{position:relative;width:100%;height:70px;display:grid;place-items:center}
      .agy-lab-gauge-graphic strong{position:absolute;white-space:nowrap;font-size:13px}
      .agy-lab-speed-dial{width:min(76px,90%);align-self:start;margin-top:5px}
      .agy-lab-speed-readout{bottom:2px}
      .agy-lab-context-ring{width:min(68px,90%)}
      .agy-lab-speed-section{margin:3px 8px 0;padding:4px 0 2px;border-top:1px solid color-mix(in srgb,var(--border) 65%,transparent);font-size:11px;font-weight:500}
      .agy-lab-model-overview .agy-lab-speed-section{margin:0;border-top:0;padding-inline:8px}
      .agy-lab-speed-plot{display:block;width:100%;height:56px;cursor:crosshair}
      .agy-lab-plot-empty{padding:10px 0;text-align:center;font-size:11px}
`;

function patchAnalytics(src, replaceOnce) {
  src = replaceOnce(src, '...(generationOwners && { turnStepIndexStart: generationOwners.get(g) ?? null })',
    '...(generationOwners && { turnStepIndexStart: generationOwners.get(g) ?? null, modelEnum: g.modelEnum ?? null })',
    'session request model enum');
  return replaceOnce(src, '  const knownExecutionEnum = generations.find(g => g.executionModelEnum)?.executionModelEnum || null;',
    `  const roleEvidence = generationOwners ? (database?.generations || []) : generations;
  const knownExecutionEnum = roleEvidence.find(g => g.executionModelEnum)?.executionModelEnum || null;`, 'session model role evidence');
}

function patchContext(src, replaceOnce) {
  const first = 'const hasProviderUsage = ';
  src = replaceOnce(src, first, "import { modelIdentity } from './dashboard.mjs';\nimport { labSpeedModelKey } from './lab-speed-session.mjs';\n\n" + first, 'context identity imports');
  // A failed generation without provider usage can still record the execution role mapping.
  src = replaceOnce(src, 'roleEvidence.find(g => g.executionModelEnum)', '(generations || []).find(g => g.executionModelEnum)', 'context model role evidence');
  const oldKey = between(src, '    const modelIdentityKey = ', '\n    const prev = map.get(key);');
  return replaceOnce(src, oldKey,
    '    const key = labSpeedModelKey({ model: g.modelName, modelEnum: g.modelEnum, role: inferredRole }, modelIdentity);', 'context model identity');
}

function patchDashboard(src, replaceOnce) {
  const legacyAverage = 'function summarizeAverageSpeed(';
  const legacy = src.includes(legacyAverage);
  const retryErrors = 'export function requestRetryErrors';
  const anchor = legacy ? between(src, legacyAverage, retryErrors) : retryErrors;
  src = replaceOnce(src, anchor, `function dashboardSpeedGroupKey(r) {
  const { id, effort } = modelIdentity(r?.model || '');
  return JSON.stringify([id || String(r?.model || '').toLowerCase(), effort || '', r?.serviceTier || '']);
}

function dashboardTukeyFence(values) {
  if (values.length < 5) return Infinity;
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = fraction => {
    const index = (sorted.length - 1) * fraction;
    const lower = Math.floor(index), upper = Math.ceil(index);
    return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
  };
  const q1 = quantile(0.25), q3 = quantile(0.75);
  return Math.max(q3 + 1.5 * (q3 - q1), q3 * 1.25);
}

function filterDashboardSpeedOutliers(list, { checkBurst = false } = {}) {
  const groups = new Map();
  for (const item of list) {
    const key = dashboardSpeedGroupKey(item.row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const kept = new Set();
  for (const group of groups.values()) {
    const sustained = group.filter(item => item.streamMs >= 3000 && item.output >= 100);
    const sustainedTps = sustained.map(item => item.tps);
    const sustainedRef = sustained.length >= 5 ? dashboardTukeyFence(sustainedTps) : Math.max(...sustainedTps);
    const withoutBursts = group.filter(item => {
      const short = item.streamMs < 3000 || item.output < 100;
      return !(checkBurst && sustained.length && short && item.fullDuration > 0 && item.streamMs > 0 &&
        item.streamMs < item.fullDuration * 0.5 && item.tps > sustainedRef * 2);
    });
    const fence = dashboardTukeyFence(withoutBursts.map(item => item.tps));
    for (const item of withoutBursts) if (item.tps <= fence) kept.add(item);
  }
  return list.filter(item => kept.has(item));
}

function summarizeSpeedBuckets(rows = []) {
  const streamRows = [], wholeRows = [];
  for (const r of rows) {
    if (!r || isAuxiliaryRequest(r)) continue;
    const output = Number(r.outputTokens);
    if (!(output > 0) || !Number.isFinite(output)) continue;
    const fullDuration = requestDuration(r);
    const streamMode = r.tpsMode === 'stream' || (r.tpsMode == null && r.streamingMs > 0 && r.tpsDurationMs === r.streamingMs);
    const bufferedTail = streamMode && isBufferedTailFlush(output, r.streamingMs, fullDuration);
    const isStream = streamMode && !bufferedTail;
    const duration = bufferedTail ? fullDuration : (r.tpsDurationMs > 0 ? r.tpsDurationMs : (isStream && r.streamingMs > 0 ? r.streamingMs : fullDuration));
    if (!(duration > 0) || !Number.isFinite(duration)) continue;
    const tps = output * MS_PER_SECOND / duration;
    const bucket = isStream ? streamRows : wholeRows;
    bucket.push({ row: r, output, duration, tps, streamMs: isStream ? r.streamingMs : 0, fullDuration });
  }
  const sum = list => {
    let output = 0, duration = 0;
    for (const row of list) {
      output += row.output;
      duration += row.duration;
    }
    const tps = duration > 0 ? Number((output * MS_PER_SECOND / duration).toFixed(1)) : null;
    return { output, duration, tps, count: list.length };
  };
  const cleanStream = filterDashboardSpeedOutliers(streamRows, { checkBurst: true });
  const cleanWhole = filterDashboardSpeedOutliers(wholeRows);
  const stream = sum(cleanStream), whole = sum(cleanWhole);
  const active = stream.duration ? stream : whole;
  const peakSource = cleanStream.length ? cleanStream : cleanWhole;
  const peakTps = peakSource.length ? Number(Math.max(...peakSource.map(item => item.tps)).toFixed(1)) : null;
  return {
    output: active.output, duration: active.duration, avgTps: active.tps, peakTps,
    avgTpsMode: stream.duration ? 'stream' : (whole.duration ? 'whole' : null),
    streamAvgTps: stream.tps, wholeAvgTps: whole.tps,
    streamCount: stream.count, wholeCount: whole.count,
  };
}

function summarizeLabDashboardSpeed(rows) {
  const { output, duration, avgTps, peakTps } = summarizeSpeedBuckets(rows);
  return { output, duration, avgTps, peakTps };
}

${legacy ? '' : retryErrors}`, 'dashboard filtered mean speed');
  const modelSpeed = between(src, '      return{...m,...summarize', 'cacheHitPercent:mIn');
  src = replaceOnce(src, modelSpeed,
    '      return{...m,...summarizeLabDashboardSpeed(rows),...summarizeTtftBucket(modelTtfts.get(m.id)),', 'dashboard model speed');
  const deviceSpeed = between(src, '    const rows = deviceRows.get(d.id);', '      cacheHitPercent: totalIn');
  src = replaceOnce(src, deviceSpeed, `    const rows = deviceRows.get(d.id);
    return {
      ...d,
      ...summarizeLabDashboardSpeed(rows),
`, 'dashboard device speed');
  if (legacy) {
    const variantCounters = between(src, '        streamOut: 0,', '        ttfts: newTtftBucket(),');
    src = replaceOnce(src, variantCounters, '', 'remove unfiltered variant speed counters');
    const variantAccumulation = between(src, '    if (outTok > 0) {\n      const fullDuration = requestDuration(r);', '    b.rows.push(r);');
    src = replaceOnce(src, variantAccumulation, '', 'remove unfiltered variant speed accumulation');
  }
  const variantAverage = between(src, legacy ? '      const streamAvgTps = b.streamDur' : '      const samples = requestSpeedSamples(b.rows);', '      const routing = b.unrecorded');
  src = replaceOnce(src, variantAverage, `      const { streamAvgTps, wholeAvgTps, streamCount, wholeCount, avgTpsMode, peakTps } = summarizeSpeedBuckets(b.rows);
      const avgTps = streamAvgTps ?? wholeAvgTps;
`, 'dashboard variant speed');
  const variantSpeed = between(src, '        ...summarizeTtftBucket(b.ttfts),\n', '\n      };');
  return replaceOnce(src, variantSpeed, `        ...summarizeTtftBucket(b.ttfts),
        streamAvgTps, wholeAvgTps, streamCount, wholeCount, avgTps, avgTpsMode, peakTps`, 'dashboard variant speed results');
}

function patchParser(src, replaceOnce) {
  const dashboardImport = between(src, 'import { classifyModelRouting,', '\nimport { readProgress,');
  src = replaceOnce(src, dashboardImport, `import { classifyModelRouting, modelIdentity, summarizeResponseModels, summarizeTtftValues } from './dashboard.mjs';
import { analyzePureStreamSpeed, isAuxRequest, isBufferedTailFlush } from './lab-speed-core.mjs';
import { labSpeedModelKey } from './lab-speed-session.mjs';`, 'parser speed imports');
  const turnTps = between(src, '    let sumOut = 0, sumDur = 0;', '\n    if (compact) {');
  src = replaceOnce(src, turnTps, `    t.tps = analyzePureStreamSpeed(turnGens, {
      peakGroup: g => labSpeedModelKey({ model: g.modelName, modelEnum: g.modelEnum, role: g.role }, modelIdentity)
    }).tps;`, 'turn speed');
  const telemetrySpeed = between(src, '      tps: generationTimeMs > 0', '      errorCount: countSessionErrors');
  src = replaceOnce(src, telemetrySpeed, `      tps: labSpeedSummary.tps, peakTps: labSpeedSummary.peakTps,
      latestTps: labSpeedSummary.lastTps ?? labSpeedSummary.history.at(-1)?.tps ?? labSpeedSummary.tps, tpsMode: labSpeedSummary.mode,
      requestCount: requests.length,
`, 'parser telemetry speed');
  const sessionTps = between(src, '  const isAuxRequest = ', '  const sessionRouting = summarizeResponseModels(decodeRequests);');
  src = replaceOnce(src, sessionTps, `  const decodeRequests = requests.filter(r => !isAuxRequest(r));
  const labSpeedSummary = analyzePureStreamSpeed(decodeRequests, {
    peakGroup: request => labSpeedModelKey(request, modelIdentity)
  });
`, 'session speed');
  src = replaceOnce(src, '      timedOutputTokens, generationTimeMs: generationTimeMs || null,',
    `      timedOutputTokens: labSpeedSummary.sample.reduce((sum, item) => sum + item.out, 0),
      generationTimeMs: labSpeedSummary.sample.reduce((sum, item) => sum + item.usedDurationMs, 0) || null,`,
    'parser telemetry sample totals');
  // Both transcript and database timing still feed TTFT and total model time.
  // The former speed counters would disagree with the filtered Lab sample.
  src = replaceOnce(src, '  let modelTimeMs = 0, timedOutputTokens = 0, generationTimeMs = 0;', '  let modelTimeMs = 0;', 'parser timing counters');
  src = replaceOnce(src, '          timedOutputTokens += output;\n          generationTimeMs += streamMs;\n', '', 'parser transcript speed counters');
  src = replaceOnce(src, '    modelTimeMs = generationTimeMs = timedOutputTokens = 0;', '    modelTimeMs = 0;', 'parser database timing reset');
  const legacyCounters = '      generationTimeMs += decodeMs;\n      timedOutputTokens += g.outputTokens;\n';
  return src.includes(legacyCounters) ? replaceOnce(src, legacyCounters, '', 'parser database speed counters') : src;
}

function patchHost(src, replaceOnce) {
  const entry = "import { devToolsPortFile } from './paths.mjs';";
  src = replaceOnce(src, entry, `${entry}\nimport { buildLabSpeedSession, labSpeedModelKey } from './lab-speed-session.mjs';`, 'host speed imports');
  const oldBreakdown = between(src, 'function buildSessionModelBreakdown(', '\n\nexport function pricedSession(');
  src = replaceOnce(src, oldBreakdown, `function buildSessionModelBreakdown(rows, requests) {
  if (rows.length <= 1) return [];
  const routingByModel = new Map();
  for (const request of requests) {
    if (!request?.responseModel || isAuxSessionRequest(request)) continue;
    const key = labSpeedModelKey(request, modelIdentity);
    if (!routingByModel.has(key)) routingByModel.set(key, []);
    routingByModel.get(key).push(request);
  }
  return rows.map(({ key, fullName, shortName, calls, totalTokens, tps, costUsd }) => {
    const { models } = summarizeResponseModels(routingByModel.get(key));
    return {
      id: key, modelName: fullName, shortName, requestCount: calls, totalTokens, avgTps: tps, costUsd,
      ...(models.length ? { responseModels: models } : {})
    };
  }).sort((a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount || a.shortName.localeCompare(b.shortName));
}`, 'session model breakdown');
  src = replaceOnce(src, `  const modelBreakdown = buildSessionModelBreakdown(requests, rates, pricingOptions);
  return { ...parsed, turns, costUsd: cost(requests), cacheSavingsUsd, modelBreakdown, settings };`,
    `  const labSpeed = buildLabSpeedSession(parsed, { estimateCost, shortModelName, modelIdentity, rates, pricingOptions, cacheSavingsUsd });
  const modelBreakdown = buildSessionModelBreakdown(labSpeed.overall.breakdown, requests);
  return { ...parsed, turns, costUsd: labSpeed.overall.cost.totalUsd ?? (requests.length ? null : 0), cacheSavingsUsd, modelBreakdown, labSpeed, settings };`, 'priced session speed');
  src = replaceOnce(src,
    "import { encodeCompactRows, extractAccountSwitchTimestamps, isBufferedTailFlush, modelIdentity, summarizeResponseModels } from './dashboard.mjs';",
    "import { encodeCompactRows, extractAccountSwitchTimestamps, modelIdentity, summarizeResponseModels } from './dashboard.mjs';", 'host model speed imports');
  return replaceOnce(src, "'native-sidebar-monitor.js', 'native-ui.js'", "'native-sidebar-monitor.js', 'lab-speed-ui.js', 'native-ui.js'", 'renderer bundle');
}

function patchComposerSpeed(src, replaceOnce) {
  const icon = '    function SpeedIcon({ tps }) {';
  const speedSpan = src.includes("FOOTER_LABEL_RESERVE.speed }, footerTpsText(liveSpeed)")
    ? "h('span', { className: 'text-sm tabular-nums agy-composer-label', 'data-agy-reserve': FOOTER_LABEL_RESERVE.speed }, footerTpsText(liveSpeed))"
    : "h('span', { className: 'text-sm tabular-nums agy-composer-label' }, `${liveSpeed} tok/s`)";
  src = replaceOnce(src, icon, `    function labComposerFallback(data) {
      const latest = speed => speed?.lastTps ?? speed?.history?.at(-1)?.tps ?? speed?.tps ?? null;
      const modelSpeed = data?.labSpeed?.models?.find(model => latest(model.speed) != null)?.speed;
      const overall = data?.labSpeed?.overall?.speed;
      const tel = data?.telemetry;
      return {
        tps: latest(modelSpeed) ?? latest(overall) ?? tel?.latestTps ?? tel?.tps ?? null,
        mode: modelSpeed?.mode ?? overall?.mode ?? tel?.tpsMode ?? null,
      };
    }

    function labComposerSignature(data) {
      const signature = globalThis.__agyLabComposerSpeed?.signature(data);
      if (signature != null) return signature;
      const { tps, mode } = labComposerFallback(data);
      return \`\${mode || ''}:\${tps ?? ''}\`;
    }

${icon}`, 'composer speed fallback');
  src = replaceOnce(src, '      const liveSpeed = stats?.latestTps ?? stats?.tps ?? null;', `      const labComposer = globalThis.__agyLabManaged ? globalThis.__agyLabComposerSpeed : null;
      const labSpeed = labComposer?.resolve(data);
      const liveSpeed = labSpeed ? labSpeed.iconTps : (globalThis.__agyLabManaged ? labComposerFallback(data).tps : (stats?.latestTps ?? stats?.tps ?? null));
      const isDualSpeed = Boolean(labSpeed?.dual);
      const speedTip = isDualSpeed ? labComposer.tooltip(labSpeed, uiText) : undefined;`, 'composer speed dial');
  src = replaceOnce(src, "'aria-label': t('会话统计'), 'data-testid': 'agy-speed-stats-trigger',",
    "'aria-label': speedTip || t('会话统计'), 'data-pt-tip': speedTip, 'data-testid': 'agy-speed-stats-trigger',", 'composer speed tooltip');
  src = replaceOnce(src, `            style: { color: speedColor }
          }, h(SpeedIcon, { tps: liveSpeed }), showSpeedLabel ? ${speedSpan} : null)),`,
    `            style: isDualSpeed ? undefined : { color: speedColor }
          }, isDualSpeed ? h('span', { className: 'inline-flex shrink-0', style: { color: speedColor } }, h(SpeedIcon, { tps: liveSpeed })) : h(SpeedIcon, { tps: liveSpeed }),
            showSpeedLabel && (labSpeed ? labComposer.renderLabel(labSpeed, { h, muted: mutedIndicators, uiText }) : ${speedSpan}))),`, 'composer speed labels');
  src = replaceOnce(src, "options.speedStats ? (tel.latestTps ?? tel.tps ?? '') : ''",
    "options.speedStats ? (globalThis.__agyLabManaged ? labComposerSignature(d) : (tel.latestTps ?? tel.tps ?? '')) : ''",
    'composer speed render signature');
  // A per-model value can change without changing the rounded session TPS.
  return replaceOnce(src, "        tel.tps ?? '', tel.peakTps ?? '', tel.latestTps ?? '', tel.cacheHitPercent ?? '',",
    "        tel.tps ?? '', tel.peakTps ?? '', tel.latestTps ?? '', tel.cacheHitPercent ?? '',\n        globalThis.__agyLabManaged && options.speedStats ? labComposerSignature(r) : '',",
    'composer speed state signature');
}

export async function adaptSpeedCore(libDir, { patchFile, replaceOnce }) {
  await cp(new URL('./lab_speed_core.mjs', import.meta.url), path.join(libDir, 'lab-speed-core.mjs'));
  await cp(new URL('./powertools_speed_ui.js', import.meta.url), path.join(libDir, 'lab-speed-ui.js'));
  const sessionFile = path.join(libDir, 'lab-speed-session.mjs');
  await cp(new URL('./powertools_speed_session.mjs', import.meta.url), sessionFile);
  await patchFile(sessionFile, src => replaceOnce(src, "'./lab_speed_core.mjs'", "'./lab-speed-core.mjs'", 'session adapter core import'));
  await patchFile(path.join(libDir, 'dashboard.mjs'), src => patchDashboard(src, replaceOnce));
  await patchFile(path.join(libDir, 'analytics.mjs'), src => patchAnalytics(src, replaceOnce));
  await patchFile(path.join(libDir, 'database.mjs'), src => replaceOnce(
    agyLabExecutorBudget.toString() + '\n' + src, 'maxTokens: first(context, 4),',
    'maxTokens: agyLabExecutorBudget(first(context, 4)),', 'executor context capacity'));
  await patchFile(path.join(libDir, 'context.mjs'), src => patchContext(src, replaceOnce));
  await patchFile(path.join(libDir, 'session-parser.mjs'), src => patchParser(src, replaceOnce));
  await patchFile(path.join(libDir, 'native-host.mjs'), src => patchHost(src, replaceOnce));
  await patchFile(path.join(libDir, 'native-ui.js'), src => {
    src = patchStatsCard(src, replaceOnce);
    src = replaceOnce(src,
      '    function ContextDetails({ data, isSubagent = false, extrasOnly = false }) {',
      '    function ContextDetails({ data, isSubagent = false, extrasOnly = false, labSection = null }) {',
      'ContextDetails labSection parameter');
    src = replaceOnce(src,
      'const showOrchestrator = Boolean(cw.hasOrchestrator) && multiModels.length > 1;',
      'const showOrchestrator = Boolean(!(extrasOnly && globalThis.__agyLabManaged && liveData?.labSpeed) && cw.hasOrchestrator) && multiModels.length > 1;',
      'hide duplicate Orchestrator context in Lab speed card');
    src = replaceOnce(src,
      `      const showStepCache = !cw.compactedPending && stepTotalIn > 0;
      return h(R.Fragment, null,
        (!extrasOnly || showStepCache || showSessionLimitControl) && h(R.Fragment, null,`,
      `      const showStepCache = !cw.compactedPending && stepTotalIn > 0;
      const showSessionBox = Boolean(!labSection && showSessionLimitControl);
      const compactLabCard = Boolean(extrasOnly && globalThis.__agyLabManaged && liveData?.labSpeed);
      if (compactLabCard && !labSection && !showSessionBox) return null;
      const showPrimaryBlock = labSection === 'stepCache' ? showStepCache : (!labSection && (!extrasOnly || showSessionBox || (showStepCache && !compactLabCard)));
      return h(R.Fragment, null,
        showPrimaryBlock && h(R.Fragment, null,`,
      'scope ContextDetails extras in Lab speed card');
    src = replaceOnce(src, "showSessionLimitControl && h('div', { className: 'agy-ctx-limit-box'",
      "showSessionBox && h('div', { className: 'agy-ctx-limit-box'", 'render one session context switcher in speed card');
    src = replaceOnce(src, "showStepCache && h('div', { className: extrasOnly ?",
      "(labSection === 'stepCache' || !compactLabCard) && showStepCache && h('div', { className: extrasOnly ?",
      'avoid repeating step cache when displaying the session context switcher');
    src = replaceOnce(src,
      `        subEntries.length > 0 && h(R.Fragment, null,
          separator('subagents-separator'),`,
      `        (!labSection ? !compactLabCard : labSection === 'subagents') && subEntries.length > 0 && h(R.Fragment, null,
          separator('subagents-separator'),`,
      'scope ContextDetails subagent contexts by labSection');
    const css = '      .agy-stats-model-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:3px 8px 3px 16px;font-variant-numeric:tabular-nums;min-width:0}\n';
    src = replaceOnce(src, css, css + SPEED_CARD_CSS, 'speed card CSS');
    return patchComposerSpeed(src, replaceOnce);
  });
}
