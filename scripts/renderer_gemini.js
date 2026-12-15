// Keep the account's remote catalogue untouched. The local Gemini provider has
// no Orchestrator row of its own, even when the account offers one.
async function agyLabGeminiStatus(status, create, proto, service) {
    const config = status?.cascadeModelConfigData;
    if (!status?.isUsingLocalGeminiApiKey || !config?.clientModelConfigs?.length ||
        !window.__agyLabBridge?.invoke) return status;
    try {
        const planners = await agyLabLocalPlannerModels(service, config.clientModelConfigs);
        const coordinator = agyLabCoordinatorValue(status.remoteCascadeModelConfigOverride);
        if (Number.isSafeInteger(coordinator)) planners.push({model: coordinator});
        const lab = await window.__agyLabBridge.invoke('gemini-external-models', planners);
        return agyLabAppendGeminiModels(status, lab, create, proto);
    } catch (error) {
        console.error('[AGY Lab] Could not load local models for Gemini API key mode', error);
        return status;
    }
}

// Reserve native choices even if their context limits are unavailable.
// Only send local model IDs, enum values and token counts across the bridge.
async function agyLabLocalPlannerModels(service, options) {
    let models;
    try {
        models = (await service?.agyLabLocalCatalogue?.())?.response?.models;
    } catch {
        console.warn('[AGY Lab] Gemini planner windows unavailable. Using saved model limits.');
    }
    const planners = [];
    for (const {modelId, disabled, modelOrAlias, agyLabByok} of options) {
        if (agyLabByok || modelId === 'gemini-pro-orchestrator-lab') continue;
        const entry = !disabled && models?.[modelId];
        const choice = modelOrAlias?.choice;
        const planner = {id: modelId};
        if (choice?.case === 'model' && Number.isSafeInteger(choice.value)) planner.model = choice.value;
        if (entry?.maxTokens) {
            planner.maxTokens = entry.maxTokens;
            planner.maxOutputTokens = entry.maxOutputTokens;
        }
        if (planner.model || planner.maxTokens) planners.push(planner);
    }
    return planners;
}

function agyLabIsCoordinator(item) {
    return /^gemini-pro-(?:coordinator$|orchestrator(?:-|$))/.test(item.modelId);
}

function agyLabCoordinatorValue(remote) {
    const original = remote?.clientModelConfigs?.find(item =>
        agyLabIsCoordinator(item) && !item.disabled && item.modelOrAlias?.choice?.case === 'model');
    return original?.modelOrAlias.choice.value;
}

function agyLabKeyRow(config, remote, fallback, create, proto) {
    if (config.clientModelConfigs.some(item => agyLabIsCoordinator(item) || item.label === 'Orchestrator')) return;
    const value = agyLabCoordinatorValue(remote) ?? proto.Model[fallback.model?.replace(/^MODEL_/, '')];
    if (!value || config.clientModelConfigs.some(item => item.modelOrAlias?.choice?.value === value)) return;
    // The coordinator asks the cloud to select roles. Local keys require an explicit pair.
    return create(proto.ClientModelConfigSchema, {
        modelId: fallback.id, label: 'Orchestrator',
        modelOrAlias: create(proto.ModelOrAliasSchema, {choice: {case: 'model', value}}),
    });
}

function agyLabAppendGeminiModels(status, lab, create, proto) {
    const config = status.cascadeModelConfigData;
    const native = config.clientModelConfigs;
    const slots = new Set(native.map(model => model.modelOrAlias?.choice?.value));
    const ids = new Set(native.map(model => model.modelId));
    const labels = new Set(native.map(model => model.label));
    const row = lab.orchestrator && agyLabKeyRow(config, status.remoteCascadeModelConfigOverride,
        lab.orchestrator, create, proto);
    const extra = [], visible = [];
    if (row) {
        extra.push(row);
        visible.push(row.label);
        slots.add(row.modelOrAlias.choice.value);
        labels.add(row.label);
    }
    const add = (model, listed, companion = false) => {
        const {id, displayName: label, supportedMimeTypes, iconDetails, maxTokens, maxOutputTokens} = model;
        const value = proto.Model[model.model.replace(/^MODEL_/, '')];
        if (!value || slots.has(value) || ids.has(id) || (!companion && labels.has(label))) return;
        const modelOrAlias = create(proto.ModelOrAliasSchema, {choice: {case: 'model', value}});
        const option = create(proto.ClientModelConfigSchema, {
            modelId: id, modelOrAlias, label, supportedMimeTypes, iconDetails, supportsImages: model.supportsImages,
            tagDescription: model.tagDescription,
        });
        option.agyLabByok = create(proto.ModelInfoSchema, {
            modelId: proto.Model.GOOGLE_GEMINI_INTERNAL_BYOM,
            modelName: 'gemini-api://127.0.0.1/models/' + id,
            displayName: label, maxTokens, maxOutputTokens,
        });
        extra.push(option);
        if (listed) visible.push(label);
        slots.add(value);
        labels.add(label);
        ids.add(id);
    };
    for (const model of lab.models) add(model, true);
    if (row) {
        for (const model of lab.roleModels) {
            // Companions share a label with their visible variant. They are
            // resolved by ID on send, never offered as standalone choices.
            const companion = agyLabIsExecutorCompanion({modelId: model.id});
            add(model, false, companion);
        }
    }
    if (!extra.length) return status;
    const clientModelSorts = config.clientModelSorts.map(sort => {
        const [first, ...rest] = sort.groups;
        if (!first || sort.name.toLowerCase() !== 'recommended') return sort;
        const modelLabels = [...first.modelLabels, ...visible];
        return {...sort, groups: [{...first, modelLabels}, ...rest]};
    });
    const local = row ? native.map(item => ({...item, agyLabKeyNative: true})) : native;
    return {...status, cascadeModelConfigData: {
        ...config, clientModelConfigs: [...local, ...extra], clientModelSorts,
        groupedModels: {...lab.groupedModels, ...config.groupedModels},
    }};
}

// The account experiment may name families absent from the local key catalogue.
// Only use a native Gemini default, never pick a paid Lab connection implicitly.
function agyLabKeyDefault(options, role) {
    const native = options.filter(item => item.agyLabKeyNative);
    if (role === 'executor') {
        const flash = native.find(item => /flash/i.test(item.modelId));
        if (flash) return flash;
        return native.find(item => item.value !== native[0]?.value) ?? native[0];
    }
    return native[0];
}

function agyLabKeyBilling(option, original) {
    if (option?.modelId === 'gemini-pro-orchestrator-lab') return 'Each model uses its own connection';
    return option?.agyLabByok ? 'Using your Lab connection' : original;
}

// The phase detector needs two distinct enums even when both roles use BYOM.
// This private value is used only on the wire. Saved picks keep their public slots.
function agyLabKeyRequest(pair, options, create, proto) {
    if (!pair) return pair;
    const planner = options.find(item => item.value === pair.planModel);
    const info = planner?.agyLabByok;
    if (pair.executionModel === undefined) {
        return info ? {...pair, planModel: info.modelId, agyLabByok: info} : pair;
    }
    const executor = options.find(item => item.value === pair.executionModel);
    const target = executor?.agyLabByok;
    if (!info && !target) return pair;
    if (!info && !planner?.agyLabKeyNative) return null;
    if (!target && !executor?.agyLabKeyNative) return null;
    const planModel = info?.modelId ?? pair.planModel;
    if (!target) return {...pair, planModel, agyLabByok: info};

    // The Gemini REST client does not consume vertexModelId. The native handoff
    // reads this descriptor from the original request, only on its execution clone.
    const budget = [target.maxTokens, target.maxOutputTokens];
    if (!budget.every(n => Number.isInteger(n) && n > 0 && n < 100000000)) return null;
    const vertexModelId = target.modelName + budget.map(n => String(n).padStart(8, '0')).join('');
    const agyLabByok = create(proto.ModelInfoSchema, {...info, vertexModelId});
    return {planModel, executionModel: 0x4c410146, agyLabByok};
}
