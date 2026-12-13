const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {compileFunction} = require('node:vm');
const {retainPicks} = require('../lab/orchestrator-retention.cjs');

const source = readFileSync(join(__dirname, '../scripts/orchestrator_picks.js'), 'utf8');
const loadHelpers = compileFunction(
    `${source}\nreturn {agyLabParsePick, agyLabEncodePick, agyLabPickRole, agyLabOrchestratorLabel, agyLabFormatOption, agyLabRenderRoleMenu, agyLabRestorePicks};`,
    ['console'],
);
const load = report => loadHelpers(report).agyLabRestorePicks;

// The host storage applies incoming patches in order and broadcasts each commit.
function nativeStorage(initial = {}) {
    const disk = {...initial};
    const listeners = new Set();
    let writes = Promise.resolve();
    return {
        async getItems() { return {...disk}; },
        onChanged(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        updateItems(changes) {
            writes = writes.then(() => {
                changes = retainPicks(disk, changes);
                for (const [key, value] of Object.entries(changes)) {
                    if (value === null) delete disk[key];
                    else disk[key] = value;
                }
                for (const listener of listeners) listener(changes);
            });
            return writes;
        },
        async settle() {
            let last;
            do {
                last = writes;
                await last;
            } while (writes !== last);
        },
    };
}

async function openWindow(storage, initial = {}, report = console) {
    let picks = {...initial};
    const listeners = [];
    const pick = payload => ({type: 'pick', payload});
    const store = {
        getState: () => ({modelSelection: {orchestratorByConversation: picks}}),
        subscribe: listener => listeners.push(listener),
        dispatch(action) {
            const {conversationId = '', model, fallbackConversationId} = action.payload;
            picks = {...picks};
            if (action.type === 'close' || (model === 0 && fallbackConversationId === undefined)) {
                delete picks[conversationId];
            } else {
                picks[conversationId] = model;
            }
            listeners.forEach(listener => listener());
        },
    };
    await load(report)(store, pick, storage);
    return {
        picks: () => picks,
        choose: (conversationId, model) => store.dispatch(pick({conversationId, model})),
        close: conversationId => store.dispatch({type: 'close', payload: {conversationId}}),
    };
}

test('overlapping writes merge distinct conversations and sync the latest shared pick', async () => {
    const storage = nativeStorage();
    const [first, second] = await Promise.all([openWindow(storage), openWindow(storage)]);
    first.choose('first', 525);
    second.choose('second', 1202);
    first.choose('shared', 525);
    second.choose('shared', 532);
    first.choose('shared', 'default');
    first.choose('', 525);
    await storage.settle();
    const expected = {first: 525, second: 1202, shared: 'default'};
    assert.deepEqual(first.picks(), {...expected, '': 525});
    assert.deepEqual(second.picks(), expected);
    assert.deepEqual((await openWindow(storage)).picks(), expected);
});

test('legacy picks restore before opening, with explicit defaults and real deletions preserved', async () => {
    const legacy = [['planner', 525], ['default', 'default'], ['clear', 1205], ['side', 0], ['', 532]];
    const storage = nativeStorage({'agy-lab.orchestratorPicks': JSON.stringify(legacy)});
    const first = await openWindow(storage, {planner: 1200});
    assert.deepEqual(first.picks(), {planner: 1200, default: 'default', clear: 1205, side: 0});
    first.choose('clear', 0);
    first.close('side');
    await storage.settle();
    assert.deepEqual((await openWindow(storage)).picks(), {planner: 525, default: 'default'});
});

test('keeps a selection made in another window while the opening snapshot is read', async () => {
    const storage = nativeStorage();
    const first = await openWindow(storage);
    const read = await storage.getItems();
    const opening = Promise.withResolvers();
    const second = openWindow({...storage, getItems: () => opening.promise});
    first.choose('planner', 525);
    await storage.settle();
    opening.resolve(read);
    assert.deepEqual((await second).picks(), {planner: 525});
});

test('stores only the latest 500 selections when the legacy store is full', async () => {
    const legacy = Array.from({length: 500}, (_, index) => [`saved-${index}`, 525]);
    const storage = nativeStorage({'agy-lab.orchestratorPicks': JSON.stringify(legacy)});
    const window = await openWindow(storage);
    window.choose('new', 1205);
    await storage.settle();
    const restored = (await openWindow(storage)).picks();
    assert.equal(Object.keys(restored).length, 500);
    assert.equal(restored.new, 1205);
    assert.equal(restored['saved-0'], undefined);
    assert.equal(restored['saved-1'], 525);
});

test('reports a failed write and keeps the selection in the current window', async () => {
    const storage = nativeStorage();
    const failure = new Error('read-only storage');
    const reported = Promise.withResolvers();
    storage.updateItems = async () => { throw failure; };
    const window = await openWindow(storage, {}, {error: (...args) => reported.resolve(args)});
    window.choose('a', 525);
    assert.equal((await reported.promise)[1], failure);
    assert.equal(window.picks().a, 525);
});

test('parses, encodes, and updates planner and executor picks independently', () => {
    const {agyLabParsePick, agyLabEncodePick, agyLabPickRole, agyLabOrchestratorLabel, agyLabFormatOption} = loadHelpers(console);

    assert.deepEqual(agyLabParsePick(undefined), {isDefault: false, planner: 0, executor: 0});
    assert.deepEqual(agyLabParsePick(0), {isDefault: false, planner: 0, executor: 0});
    assert.deepEqual(agyLabParsePick('default'), {isDefault: true, planner: 0, executor: 0});
    assert.deepEqual(agyLabParsePick(525), {isDefault: false, planner: 525, executor: 0});
    assert.deepEqual(agyLabParsePick('0:1202'), {isDefault: false, planner: 0, executor: 1202});
    assert.deepEqual(agyLabParsePick('525:1202'), {isDefault: false, planner: 525, executor: 1202});
    assert.deepEqual(agyLabParsePick('bad'), {isDefault: false, planner: 0, executor: 0});

    assert.equal(agyLabEncodePick(0, 0), 0);
    assert.equal(agyLabEncodePick(525, 0), 525);
    assert.equal(agyLabEncodePick(0, 1202), '0:1202');
    assert.equal(agyLabEncodePick(525, 1202), '525:1202');

    assert.equal(agyLabPickRole(0, 'planner', 525), 525);
    assert.equal(agyLabPickRole(0, 'executor', 1202), '0:1202');
    assert.equal(agyLabPickRole(525, 'executor', 1202), '525:1202');
    assert.equal(agyLabPickRole('525:1202', 'planner', 532), '532:1202');
    assert.equal(agyLabPickRole('525:1202', 'executor', 1205), '525:1205');
    assert.equal(agyLabPickRole('default', 'executor', 1202), '0:1202');
    assert.equal(agyLabPickRole('default', 'planner', 532), 532);

    assert.equal(agyLabOrchestratorLabel('Gemini 4 Neon XHigh', 'GPT-5.4 High'), 'Gemini 4 Neon XHigh / GPT-5.4 High');
    assert.equal(agyLabOrchestratorLabel('Gemini 4 Neon XHigh', ''), 'Gemini 4 Neon XHigh');
    assert.equal(agyLabOrchestratorLabel('', 'GPT-5.4 High'), 'GPT-5.4 High');
    assert.equal(agyLabOrchestratorLabel('', ''), '');

    const options = [{value: 525, label: 'Neon'}, {value: 1202, label: 'GPT-5.4'}];
    assert.equal(agyLabFormatOption(options, 1202, options[0], opt => opt.label), 'GPT-5.4');
    assert.equal(agyLabFormatOption(options, 9999, options[0], opt => opt.label), 'Neon');
    assert.equal(agyLabFormatOption(options, -1, options[0], opt => opt.label), 'Unavailable');
    assert.equal(agyLabFormatOption(options, 9999, undefined, opt => opt.label), '');
});

test('persists and syncs per-conversation executor and dual-role picks across windows', async () => {
    const storage = nativeStorage();
    const [first, second] = await Promise.all([openWindow(storage), openWindow(storage)]);
    first.choose('exec-only', '0:1202');
    second.choose('both', '525:1205');
    first.choose('both', '532:1205');
    await storage.settle();
    const expected = {'exec-only': '0:1202', both: '532:1205'};
    assert.deepEqual(first.picks(), expected);
    assert.deepEqual(second.picks(), expected);
    assert.deepEqual((await openWindow(storage)).picks(), expected);
});

test('renders symmetric planner and executor submenus with default option and translation guards', () => {
    const {agyLabRenderRoleMenu} = loadHelpers(console);
    const React = {
        Fragment: 'Fragment',
        createElement: (type, props, ...children) => ({type, props, children}),
    };
    const tracked = [];
    let closed = 0;
    let defaultPicked = 0;
    const onPlanPick = () => {};
    const onExecPick = () => {};
    const tree = agyLabRenderRoleMenu({
        React,
        Sub: 'Sub',
        Trigger: 'Trigger',
        Popup: 'Popup',
        Item: 'Item',
        Sep: 'Sep',
        Picker: 'Picker',
        closeMenu: () => { closed += 1; },
        track: (kind, target) => tracked.push([kind, target]),
        rows: ['p-row'],
        index: 'p-idx',
        selected: {value: 525},
        defaultModelOption: {value: 532},
        onPick: onPlanPick,
        defaultOption: {selected: false, onPick: () => { defaultPicked += 1; }},
        collisionBoundary: 'viewport',
        hideThinkingEffort: false,
        veKey: 'v211',
        roles: {
            isDefault: false,
            plannerSummary: 'Neon XHigh',
            executorSummary: 'GPT-5.4 High',
            executor: {
                rows: ['e-row'],
                index: 'e-idx',
                selected: {value: 1202},
                defaultModelOption: {value: 525},
                onPick: onExecPick,
            },
        },
    });
    assert.equal(tree.type, 'Fragment');
    const [defaultBlock, plannerSub, executorSub] = tree.children;
    const defaultItem = defaultBlock.children[0];
    assert.equal(defaultItem.props['data-testid'], 'orchestrator-picker-default');
    defaultItem.props.onClick({currentTarget: 'btn'});
    assert.deepEqual(tracked, [['default', 'btn']]);
    assert.equal(defaultPicked, 1);
    assert.equal(closed, 1);

    assert.equal(plannerSub.props.title, 'Orchestrator Model');
    assert.equal(plannerSub.children[0].props['data-testid'], 'orchestrator-picker-planner-role');
    assert.equal(plannerSub.children[0].children[1].props['data-testid'], 'model-selector-orchestrator-model');
    assert.equal(plannerSub.children[0].children[1].children[0], 'Neon XHigh');
    assert.equal(plannerSub.children[1].children[0].props.onPick, onPlanPick);

    assert.equal(executorSub.props.title, 'Executor Model');
    assert.equal(executorSub.children[0].props['data-testid'], 'orchestrator-picker-executor-role');
    assert.equal(executorSub.children[0].children[1].props['data-testid'], 'model-selector-orchestrator-model');
    assert.equal(executorSub.children[0].children[1].children[0], 'GPT-5.4 High');
    assert.equal(executorSub.children[1].children[0].props.onPick, onExecPick);

    const defaultTree = agyLabRenderRoleMenu({
        React,
        Sub: 'Sub',
        Trigger: 'Trigger',
        Popup: 'Popup',
        Item: 'Item',
        Sep: 'Sep',
        Picker: 'Picker',
        closeMenu: () => {},
        track: () => {},
        rows: ['p-row'],
        index: 'p-idx',
        selected: undefined,
        defaultModelOption: {value: 532},
        onPick: onPlanPick,
        defaultOption: {selected: true, onPick: () => {}},
        collisionBoundary: 'viewport',
        hideThinkingEffort: false,
        veKey: 'v211',
        roles: {isDefault: true, plannerSummary: 'Default', executorSummary: 'Default', executor: undefined},
    });
    assert.equal(defaultTree.children[1].children[0].children[1].props['data-testid'], undefined);
    assert.equal(defaultTree.children[2], undefined);
});

test('a full catalogue cannot prune the choice concurrently refreshed in another window', async () => {
    const prefix = 'agy-lab.orchestratorPick.';
    for (const updateFirst of [true, false]) {
        const data = Object.fromEntries(Array.from({length: 500}, (_, index) =>
            [prefix + index, JSON.stringify([525, index])]));
        const storage = nativeStorage({...data, 'host-setting': 'unchanged'});
        const [a, b] = await Promise.all([openWindow(storage), openWindow(storage)]);
        if (updateFirst) b.choose('0', '532:1205');
        a.choose('new', 1202);
        if (!updateFirst) b.choose('0', '532:1205');
        await storage.settle();
        const restored = (await openWindow(storage)).picks();
        assert.equal(restored.new, 1202);
        assert.equal(restored['0'], '532:1205');
        assert.equal(restored['1'], undefined);
        assert.equal(Object.keys(restored).length, 500);
        assert.deepEqual(a.picks(), restored);
        assert.deepEqual(b.picks(), restored);
        assert.equal((await storage.getItems())['host-setting'], 'unchanged');
    }
});

test('damaged selections are isolated, fail closed, and can be replaced in the same session', async () => {
    const prefix = 'agy-lab.orchestratorPick.';
    const storage = nativeStorage({
        'agy-lab.orchestratorPicks': JSON.stringify([['previous', 1205], null, ['old', 'bad']]),
        [prefix + 'broken']: '[',
        [prefix + 'valid']: '[525,1]',
    });
    const errors = [];
    const log = {error: message => errors.push(message)};
    const a = await openWindow(storage, {}, log);
    assert.deepEqual(a.picks(), {previous: 1205, old: -1, broken: -1, valid: 525});
    assert.ok(errors.length);
    const {agyLabParsePick, agyLabPickRole} = loadHelpers(log);
    assert.equal(agyLabParsePick(a.picks().broken).planner, -1);
    a.choose('broken', agyLabPickRole(a.picks().broken, 'executor', 1202));
    a.choose('old', 'default');
    await storage.settle();
    await storage.updateItems({[prefix + 'other']: '{}', [prefix + 'valid']: '[532,2]'});
    assert.equal(a.picks().other, -1);
    assert.equal(a.picks().valid, 532);
    assert.equal((await openWindow(storage, {}, log)).picks().broken, '0:1202');
    assert.equal(a.picks().old, 'default');
});
