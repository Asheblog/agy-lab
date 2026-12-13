function agyLabParsePick(value) {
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

function agyLabMapExecutor(value, catalog) {
    if (!value || !Array.isArray(catalog)) return value;
    const regular = catalog.find(item => item?.value === value);
    if (!regular?.modelId?.startsWith('agy-ext-') || agyLabIsExecutorCompanion(regular)) return value;
    const execId = 'agy-ext--exec-' + regular.modelId.slice('agy-ext-'.length);
    const exec = catalog.find(item => !item?.disabled && item?.modelId === execId && item?.value);
    // A missing companion (e.g. exhausted slots) must not enable a shared checkpoint.
    return exec ? exec.value : null;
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
    const limit = 500;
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

    function receive(changes, sync) {
        for (const [key, raw] of Object.entries(changes)) {
            if (!key.startsWith(prefix) || key === prefix) continue;
            const id = key.slice(prefix.length);
            const record = raw === null ? legacy.get(id) : JSON.parse(raw);
            saved.delete(id);
            if (record?.[0] != null) saved.set(id, record);
            if (sync && !pending.has(id)) restore(id, saved.get(id)?.[0]);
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
        legacy = new Map(JSON.parse(items[legacyKey] ?? '[]')
            .filter(([id]) => id).map(([id, model]) => [id, [model, 0]]));
        for (const entry of legacy) saved.set(...entry);
        receive({...items, ...earlyChanges}, false);
        earlyChanges = undefined;
        for (const [id, [model]] of saved) {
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
                restore(id, saved.get(id)?.[0]);
            }
            if (saved.size <= limit) return;
            const oldest = [...saved].filter(([id]) => !pending.has(id))
                .sort((left, right) => left[1][1] - right[1][1]).slice(0, saved.size - limit);
            if (oldest.length) {
                await storage.updateItems(Object.fromEntries(oldest.map(([id]) => [prefix + id, deleteValue(id)])));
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
