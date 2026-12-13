function agyLabParsePick(value) {
    if (value === -1) return {isDefault: false, planner: -1, executor: -1};
    if (value === 'default') return {isDefault: true, planner: 0, executor: 0};
    if (typeof value === 'number') {
        return {isDefault: false, planner: Number.isInteger(value) && value > 0 ? value : 0, executor: 0};
    }
    if (typeof value === 'string') {
        const match = /^(\d+):(\d+)$/.exec(value);
        if (match) {
            const planner = Number(match[1]);
            const executor = Number(match[2]);
            if (Number.isSafeInteger(planner) && Number.isSafeInteger(executor)) {
                return {isDefault: false, planner, executor};
            }
        }
    }
    return {isDefault: false, planner: 0, executor: 0};
}

function agyLabEncodePick(planner, executor) {
    const p = Number.isInteger(planner) && planner > 0 ? planner : 0;
    const e = Number.isInteger(executor) && executor > 0 ? executor : 0;
    return e ? `${p}:${e}` : p;
}

function agyLabPickRole(current, role, model) {
    const picked = agyLabParsePick(current);
    return role === 'executor'
        ? agyLabEncodePick(picked.planner, model)
        : agyLabEncodePick(model, picked.executor);
}

function agyLabOrchestratorLabel(plannerLabel, executorLabel) {
    if (plannerLabel && executorLabel) return `${plannerLabel} / ${executorLabel}`;
    return plannerLabel || executorLabel || '';
}

function agyLabFormatOption(options, value, fallback, format, index, hideEffort) {
    if (value < 0) return 'Unavailable';
    const option = options.find(item => item.value === value) ?? fallback;
    return option ? format(option, index, hideEffort) : '';
}

function agyLabIsExecutorCompanion(option) {
    return option.modelId?.startsWith('agy-ext--exec-');
}

// Map only a real handoff. The native resolver first collapses identical model choices.
function agyLabExecutionPair(pair, catalog) {
    const value = pair?.executionModel;
    if (!value) return pair;
    const regular = catalog.find(item => item?.value === value);
    if (!regular?.modelId?.startsWith('agy-ext-') || agyLabIsExecutorCompanion(regular)) return pair;
    const execId = 'agy-ext--exec-' + regular.modelId.slice('agy-ext-'.length);
    const find = id => catalog.find(item => !item?.disabled && item?.modelId === id && item?.value);
    let exec = find(execId);
    // AGY carries the mapping on the hidden entry, local to this catalogue.
    const prefix = 'agy-lab:planner:';
    if (exec?.tagDescription?.startsWith(prefix)) {
        const planner = catalog.find(item => item?.value === pair.planModel);
        if (!planner?.modelId) return null;
        try {
            const limits = JSON.parse(exec.tagDescription.slice(prefix.length));
            if (Object.hasOwn(limits, planner.modelId)) {
                const tokens = limits[planner.modelId];
                if (!Number.isSafeInteger(tokens) || tokens <= 0) return null;
                exec = find(execId + '--ctx' + tokens);
            }
        } catch (error) {
            console.error('[AGY Lab] Invalid executor context mapping', error);
            return null;
        }
    }
    // A missing companion must not silently ignore the execution model's configured limit.
    return exec ? {...pair, executionModel: exec.value} : null;
}

function agyLabRenderRoleMenu(props) {
    const {
        React, Sub, Trigger, Popup, Item, Sep, Picker,
        closeMenu, track, rows, index, selected, defaultModelOption, onPick,
        defaultOption, collisionBoundary, hideThinkingEffort, veKey, roles,
    } = props;
    const roleRow = (testId, title, summary, subProps) => React.createElement(
        Sub, {title},
        React.createElement(
            Trigger, {'data-testid': testId, disabled: subProps.rows.length === 0},
            React.createElement('span', {className: 'shrink-0 text-sm text-left'}, title),
            summary && React.createElement('span', {
                'data-testid': roles.isDefault || summary === 'Unavailable'
                    ? void 0
                    : 'model-selector-orchestrator-model',
                className: 'min-w-0 truncate opacity-70 text-sm',
            }, summary),
        ),
        React.createElement(
            Popup, {side: 'right', align: 'start', collisionBoundary, className: 'min-w-56'},
            React.createElement(Picker, {
                ...subProps,
                submenuCollisionBoundary: collisionBoundary,
                hideThinkingEffort,
                veKey,
            }),
        ),
    );
    return React.createElement(
        React.Fragment, null,
        defaultOption && React.createElement(
            React.Fragment, null,
            React.createElement(
                Item, {
                    'data-testid': 'orchestrator-picker-default',
                    selected: defaultOption.selected,
                    onClick: event => {
                        track?.('default', event.currentTarget);
                        defaultOption.onPick();
                        closeMenu();
                    },
                },
                React.createElement('span', {className: 'truncate'}, 'Default (Gemini Pro)'),
            ),
            React.createElement(Sep, null),
        ),
        roleRow('orchestrator-picker-planner-role', 'Orchestrator Model', roles.plannerSummary, {
            rows, index, selected, defaultModelOption, onPick,
        }),
        roles.executor && roleRow(
            'orchestrator-picker-executor-role', 'Executor Model', roles.executorSummary, roles.executor,
        ),
    );
}

async function agyLabRestorePicks(store, pick, storage) {
    const legacyKey = 'agy-lab.orchestratorPicks';
    const prefix = 'agy-lab.orchestratorPick.';
    const picks = () => store.getState().modelSelection.orchestratorByConversation;
    const report = error => console.error('[AGY Lab] Could not save Orchestrator selections', error);
    const pending = new Map();
    const saved = new Map();
    let legacy;
    let earlyChanges = {};
    let previous = picks();
    let restoring = false;

    function restore(id, model) {
        if (model === picks()[id]) return;
        restoring = true;
        try {
            store.dispatch(pick(model === undefined
                ? {conversationId: id, model: 0}
                : {conversationId: id, model, fallbackConversationId: id}));
        } finally {
            restoring = false;
        }
    }

    // Keep the unavailable marker local to the affected conversation. The user
    // can replace it by choosing either role or the explicit server default.
    function storedModel(model) {
        const parsed = agyLabParsePick(model);
        if (model === 0 || parsed.isDefault || parsed.planner > 0 || parsed.executor > 0) return model;
        console.error('[AGY Lab] Invalid Orchestrator selection, please reselect the model');
        return -1;
    }

    function decode(raw) {
        try {
            return JSON.parse(raw);
        } catch {
            console.error('[AGY Lab] Unreadable Orchestrator selection');
            return undefined;
        }
    }

    function receive(changes, sync) {
        for (const [key, raw] of Object.entries(changes)) {
            if (!key.startsWith(prefix) || key === prefix) continue;
            const id = key.slice(prefix.length);
            const record = raw === null ? null : decode(raw);
            if (raw === null && legacy.has(id)) saved.set(id, legacy.get(id));
            else if (record === null) saved.delete(id);
            else saved.set(id, storedModel(Array.isArray(record) ? record[0] : undefined));
            if (sync && !pending.has(id)) restore(id, saved.get(id));
        }
    }

    // Keep the old array as an immutable migration source. A deletion must also
    // mask its old entry individually so a second window cannot bring it back.
    const deleteValue = id => legacy.has(id) ? 'null' : null;
    const unsubscribe = storage.onChanged(changes => {
        if (earlyChanges) Object.assign(earlyChanges, changes);
        else receive(changes, true);
    });
    try {
        const items = await storage.getItems();
        legacy = new Map();
        const rows = decode(items[legacyKey] ?? '[]');
        if (Array.isArray(rows)) {
            for (const row of rows) {
                if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[0]) continue;
                legacy.set(row[0], storedModel(row[1]));
            }
        }
        for (const entry of legacy) saved.set(...entry);
        receive({...items, ...earlyChanges}, false);
        earlyChanges = undefined;
        for (const [id, model] of saved) {
            if (!(id in picks())) restore(id, model);
        }
        previous = picks();
    } catch (error) {
        unsubscribe();
        throw error;
    }

    async function save(changes, updates) {
        try {
            // Native storage serializes writes. Separate keys keep a window's
            // patch from overwriting the selections made in another window.
            await storage.updateItems(changes);
            for (const [id, update] of updates) {
                if (pending.get(id) !== update) continue;
                pending.delete(id);
                restore(id, saved.get(id));
            }
        } catch (error) {
            for (const [id, update] of updates) {
                if (pending.get(id) === update) pending.delete(id);
            }
            report(error);
        }
    }

    store.subscribe(() => {
        const current = picks();
        if (current === previous) return;
        const before = previous;
        previous = current;
        if (restoring) return;
        const changes = {};
        const updates = new Map();
        for (const id of new Set([...Object.keys(before), ...Object.keys(current)])) {
            if (!id || before[id] === current[id]) continue;
            const model = current[id];
            const update = Symbol();
            pending.set(id, update);
            updates.set(id, update);
            changes[prefix + id] = model === undefined ? deleteValue(id) : JSON.stringify([model, Date.now()]);
        }
        if (updates.size) void save(changes, updates);
    });
}
