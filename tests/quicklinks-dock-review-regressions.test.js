import { afterEach, expect, it, vi } from 'vitest';
import { IS_SAFARI } from '../scripts/platform/target.js';
import { SYNC_DOC_KEYS } from '../scripts/platform/storage-model.js';
import { getStorageData, setStorageData, triggerStorageChange } from './setup.js';
import { freshDockWithMocks, mountDockDom } from './dock-test-helpers.js';

const photo = '__SYSTEM_PHOTOS__';
const settings = '__SYSTEM_SETTINGS__';
const a = 'qlink_a';
const b = 'qlink_b';
const c = 'qlink_c';
const item = (id, title = id) => ({ _id: id, title, url: `https://example.com/${id}` });
const chromeSet = (id, links) => ({
    quicklinksActiveSet: id,
    [`quicklinksChunkSet_${id}_index`]: [`quicklinksChunkSet_${id}_0`],
    [`quicklinksChunkSet_${id}_0`]: links
});

let store;
let dock;
async function initStore(seed) {
    vi.resetModules();
    setStorageData(seed);
    ({ store } = await import('../scripts/domains/quicklinks/store.js'));
    await store.init();
    return store;
}

afterEach(() => {
    store?.destroy();
    dock?.destroy();
    store = dock = undefined;
    vi.restoreAllMocks();
    vi.doUnmock('../scripts/domains/quicklinks/store.js');
    vi.doUnmock('../scripts/libs/sortable-loader.js');
    vi.doUnmock('../scripts/shared/favicon.js');
    document.body.replaceChildren();
});

function legacyLayout() {
    const valid = Array.from({ length: 10 }, (_, index) => `qlink_saved_${index}`);
    const missing = Array.from({ length: 9 }, (_, index) => `qlink_missing_${index}`);
    const entries = valid.flatMap((id, index) =>
        index < missing.length ? [id, missing[index]] : [id]
    );
    return {
        valid,
        missing,
        data: {
            quicklinksItems: [photo, settings, ...entries],
            quicklinksDockPins: valid,
            quicklinksDockCount: 10,
            ...chromeSet('legacy', Object.fromEntries(valid.map((id) => [id, item(id)])))
        }
    };
}

it.runIf(!IS_SAFARI)('shows all ten saved Dock links despite nine stale layout references', async () => {
    const { valid, data } = legacyLayout();
    await initStore(data);

    expect(store.getDockItems().map(({ _id }) => _id)).toEqual(valid);
    expect(store.getAllItems().map(({ _id }) => _id)).toEqual([photo, settings, ...valid]);
    expect(getStorageData()).toEqual(data);
});

it.runIf(!IS_SAFARI)('saves quicklink changes without discarding unresolved layout references', async () => {
    const { valid, missing, data } = legacyLayout();
    await initStore(data);

    await expect(store.addItem(item(c))).resolves.toMatchObject({ _id: c });
    const reordered = [...valid].reverse();
    await store.reorderDock(reordered);
    await expect(store.bulkAddItems([{ pageIndex: 0, items: [item(b)] }])).resolves.toMatchObject({
        status: 'success',
        success: 1
    });

    const persisted = getStorageData();
    expect(persisted.quicklinksItems).toEqual(expect.arrayContaining([...missing, c]));
    store.destroy();
    await initStore(persisted);
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual(reordered);
    expect(store.getItem(c)).toMatchObject({ url: item(c).url });
});

it.runIf(!IS_SAFARI)('keeps unresolved pins when the layout syncs before its active chunk set', async () => {
    const { valid, missing, data } = legacyLayout();
    await initStore(data);
    const pin = missing[0];
    const received = {
        ...data,
        quicklinksItems: [...data.quicklinksItems, a],
        quicklinksDockPins: [pin, ...valid]
    };
    setStorageData(received);
    triggerStorageChange({
        quicklinksItems: { newValue: received.quicklinksItems },
        quicklinksDockPins: { newValue: received.quicklinksDockPins }
    });
    await store._reloadQueue;
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual(valid);
    expect(getStorageData()).toEqual(received);

    setStorageData({
        ...received,
        ...chromeSet('incoming', {
            ...data.quicklinksChunkSet_legacy_0,
            [pin]: item(pin),
            [a]: item(a)
        })
    });
    triggerStorageChange({ quicklinksActiveSet: { newValue: 'incoming' } });
    await store._reloadQueue;
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual([pin, ...valid.slice(0, -1)]);
    expect(store.getItem(a)).toMatchObject({ url: item(a).url });
});

it.runIf(!IS_SAFARI)('rebases a save when the missing entity syncs during local staging', async () => {
    const layout = [photo, settings, a, b];
    await initStore({
        quicklinksItems: layout,
        quicklinksDockPins: [a, b],
        ...chromeSet('previous', { [a]: item(a) })
    });
    const remote = chromeSet('remote', { [a]: item(a), [b]: item(b) });
    const set = chrome.storage.sync.set.getMockImplementation();
    let delivered = false;
    vi.spyOn(chrome.storage.sync, 'set').mockImplementation(async (patch) => {
        await set(patch);
        if (!delivered && Object.keys(patch).some((key) => key.endsWith('_index'))) {
            delivered = true;
            await set(remote);
        }
    });

    await store.addItem(item(c));

    const persisted = getStorageData();
    const activeChunk = persisted[`quicklinksChunkSet_${persisted.quicklinksActiveSet}_0`];
    expect(activeChunk).toMatchObject({ [b]: item(b), [c]: item(c) });
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual([a, b]);
});

it.runIf(!IS_SAFARI)('does not clean up a pin that belongs to a folder still syncing', async () => {
    const folder = 'qfolder_incoming';
    const layout = [photo, settings, folder, b, c];
    const pins = [a, b];
    const seed = {
        quicklinksItems: layout,
        quicklinksDockPins: pins,
        ...chromeSet('previous', { [a]: item(a), [b]: item(b), [c]: item(c) })
    };
    await initStore(seed);
    await store._writeQueue;
    expect(getStorageData()).toEqual(seed);

    await expect(store.pinToDock(c)).resolves.toMatchObject({ ok: true });
    const expectedPins = [...pins, c];
    expect(getStorageData().quicklinksDockPins).toEqual(expectedPins);

    setStorageData({
        ...getStorageData(),
        ...chromeSet('incoming', {
            [folder]: { _id: folder, type: 'folder', children: [a] },
            [a]: item(a),
            [b]: item(b),
            [c]: item(c)
        })
    });
    triggerStorageChange({ quicklinksActiveSet: { newValue: 'incoming' } });
    await store._reloadQueue;
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual(expectedPins);
});

it.runIf(!IS_SAFARI)('merges links using visible pages, without counting unresolved entries', async () => {
    const missing = 'qlink_missing';
    await initStore({
        quicklinksItems: [photo, settings, missing, a, b, c],
        quicklinksDockPins: [photo],
        ...chromeSet('previous', { [a]: item(a), [b]: item(b), [c]: item(c) })
    });
    store.setPageSizeHint(4);

    const folder = await store.mergeItemsIntoFolder(a, b);

    expect(store.getPage(0).map(({ _id }) => _id)).toEqual([photo, settings, folder._id]);
    expect(store.getPage(1).map(({ _id }) => _id)).toEqual([c]);
    expect(getStorageData().quicklinksItems).toContain(missing);
});

it.runIf(!IS_SAFARI)('retains explicit boundaries around a page whose only entity is unresolved', async () => {
    const missing = 'qlink_missing_page';
    const initial = {
        quicklinksItems: [photo, settings, a, '__PAGE_BREAK__', missing, '__PAGE_BREAK__', b],
        quicklinksDockPins: [a],
        ...chromeSet('previous', { [a]: item(a), [b]: item(b) })
    };
    await initStore(initial);
    await store.addItem(item(c));
    const persisted = getStorageData();
    expect(persisted.quicklinksItems).toEqual([...initial.quicklinksItems, c]);

    const active = persisted.quicklinksActiveSet;
    const key = `quicklinksChunkSet_${active}_0`;
    setStorageData({ ...persisted, [key]: { ...persisted[key], [missing]: item(missing) } });
    store.destroy();
    await initStore(getStorageData());
    expect(store.getPage(1).map(({ _id }) => _id)).toEqual([missing]);
    expect(store.getPage(2).map(({ _id }) => _id)).toEqual([b, c]);
});

it.runIf(!IS_SAFARI)('prioritizes an explicit pin without deleting pending pins at the display limit', async () => {
    const folder = 'qfolder_incoming';
    await initStore({
        quicklinksItems: [photo, settings, folder, b],
        quicklinksDockPins: [a],
        quicklinksDockCount: 1,
        ...chromeSet('previous', { [a]: item(a), [b]: item(b) })
    });
    await store._writeQueue;
    await expect(store.pinToDock(b)).resolves.toEqual({ ok: true });
    expect(getStorageData().quicklinksDockPins).toEqual([b, a]);
    const received = {
        ...getStorageData(),
        ...chromeSet('incoming', {
            [folder]: { _id: folder, type: 'folder', children: [a] },
            [a]: item(a), [b]: item(b)
        })
    };
    setStorageData(received);
    await store.loadData();
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual([b]);
    await store.unpinFromDock(b);
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual([a]);
});

it.runIf(!IS_SAFARI)('keeps edited visible pages stable when unresolved entries are reinserted', async () => {
    await initStore({ quicklinksItems: [photo, settings, a, b], quicklinksDockPins: [a],
        ...chromeSet('previous', { [a]: item(a), [b]: item(b) }) });
    const missing = 'qlink_missing';
    const pb = '__PAGE_BREAK__';
    for (const raw of [
        [photo, settings, a, pb, missing, b, c],
        [photo, settings, a, pb, missing, pb, b, c],
        [photo, settings, missing, a, b, pb, c],
        [photo, settings, a, pb, b, missing]
    ]) {
        const layout = store._readStoredLayout({ quicklinksItems: raw },
            new Map([[a, item(a)], [b, item(b)], [c, item(c)]]));
        for (const edited of [
            [photo, settings, a, b, c],
            [photo, settings, a, pb, c, b],
            [photo, settings, b, c, pb, a]
        ]) {
            const saved = store._retainUnresolvedLayoutRefs(layout, edited);
            expect(saved).toContain(missing);
            expect(store._normalizeItemsStructure(saved.filter((id) => id !== missing))).toEqual(edited);
        }
    }
    setStorageData({
        quicklinksItems: [photo, settings, a, pb, missing, b, c],
        quicklinksDockPins: [a],
        ...chromeSet('reorder', { [a]: item(a), [b]: item(b), [c]: item(c) })
    });
    await store.loadData();
    await store.reorderFromDom([[photo, settings, a], [c, b]]);
    await store.loadData();
    expect(store.getPage(1).map(({ _id }) => _id)).toEqual([c, b]);
    await store.reorderFromDom([[photo, settings, a, c, b]]);
    await store.loadData();
    expect(store.getPages().map((page) => page.map(({ _id }) => _id))).toEqual([[photo, settings, a, c, b]]);
});

it.runIf(!IS_SAFARI)('does not reserve capacity for orphan pins when only a link is unresolved', async () => {
    await initStore({
        quicklinksItems: [photo, settings, 'qlink_missing', b],
        quicklinksDockPins: [a],
        quicklinksDockCount: 1,
        ...chromeSet('previous', { [b]: item(b) })
    });
    await store._writeQueue;
    await expect(store.pinToDock(b)).resolves.toMatchObject({ ok: true });
    expect(getStorageData().quicklinksDockPins).toEqual([b, a]);
});

it.runIf(!IS_SAFARI)('preserves pins that arrive before their layout and folder membership', async () => {
    for (const hasFolder of [false, true]) {
        store?.destroy();
        const folder = 'qfolder_saved';
        const seed = {
            quicklinksItems: [photo, settings, ...(hasFolder ? [folder] : []), 'qlink_missing', c],
            quicklinksDockPins: [b], quicklinksDockCount: 2,
            ...chromeSet('old', { [a]: item(a), [c]: item(c),
                ...(hasFolder ? { [folder]: { _id: folder, type: 'folder', children: [a] } } : {})
            })
        };
        await initStore(seed);
        await store._writeQueue;
        expect(getStorageData()).toEqual(seed);
        await store.pinToDock(c);
        expect(getStorageData().quicklinksDockPins).toEqual([b, c]);
        setStorageData({
            ...getStorageData(),
            quicklinksItems: [...seed.quicklinksItems, ...(hasFolder ? [] : [b])],
            ...chromeSet('incoming', { [a]: item(a), [b]: item(b), [c]: item(c),
                qlink_missing: item('qlink_missing'),
                ...(hasFolder ? { [folder]: { _id: folder, type: 'folder', children: [a, b] } } : {})
            })
        });
        await store.loadData();
        expect(store.getDockItems().map(({ _id }) => _id)).toEqual([b, c]);
    }
});

it.runIf(!IS_SAFARI)('rebases folder renames without reverting remote membership', async () => {
    const folder = 'qfolder_saved';
    const folderData = { _id: folder, type: 'folder', title: 'Before', children: [a] };
    const seed = { [folder]: folderData, [a]: item(a), [b]: item(b) };
    await initStore({ quicklinksItems: [photo, settings, folder, 'qlink_missing'],
        quicklinksDockPins: [a], ...chromeSet('previous', seed) });
    const set = chrome.storage.sync.set.getMockImplementation();
    let delivered = false;
    vi.spyOn(chrome.storage.sync, 'set').mockImplementation(async (patch) => {
        await set(patch);
        if (!delivered && Object.keys(patch).some((key) => key.endsWith('_index'))) {
            delivered = true;
            await set(chromeSet('remote', { ...seed, [folder]: { ...folderData, children: [a, b] } }));
        }
    });
    await store.renameFolder(folder, 'After');
    expect(store.getItem(folder)).toMatchObject({ title: 'After', children: [a, b] });
});

it.runIf(!IS_SAFARI)('initializes default pins from valid links despite unresolved layout entries', async () => {
    await initStore({
        quicklinksItems: [photo, settings, a, b],
        quicklinksDockPins: [],
        ...chromeSet('previous', { [a]: item(a) })
    });
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual([photo, settings, a]);
    expect(getStorageData().quicklinksDockPins).toEqual([photo, settings, a]);
});

it.runIf(!IS_SAFARI)('keeps a published Chrome update successful if obsolete-key removal fails', async () => {
    await initStore({
        quicklinksItems: [photo, settings, a],
        quicklinksDockPins: [a],
        ...chromeSet('first', { [a]: item(a) })
    });
    await store.updateItem(a, { title: 'First edit' });
    const remove = vi.spyOn(chrome.storage.sync, 'remove').mockClear().mockRejectedValueOnce(
        new Error('MAX_WRITE_OPERATIONS_PER_MINUTE')
    );
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    chrome.storage.sync.set.mockClear();
    await store.updateItem(a, { title: 'Second edit' });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(chrome.storage.sync.set.mock.calls.filter(([patch]) => patch.quicklinksActiveSet)).toHaveLength(1);
    expect(store.getItem(a).title).toBe('Second edit');
    expect(log).toHaveBeenCalled();
});

it.runIf(!IS_SAFARI)('keeps the last complete Chrome view and wakes up only for active data arriving late', async () => {
    await initStore({
        quicklinksItems: [photo, settings, a],
        quicklinksDockPins: [a],
        ...chromeSet('first', { [a]: item(a) })
    });
    const old = getStorageData();
    const manifest = 'quicklinksChunkSet_next_index';
    const chunk = 'quicklinksChunkSet_next_0';
    const nextLayout = {
        ...old,
        quicklinksItems: [photo, settings, a, b],
        quicklinksDockPins: [a, b],
        quicklinksActiveSet: 'next'
    };
    setStorageData(nextLayout);
    triggerStorageChange({ quicklinksActiveSet: { newValue: 'next' } });
    await store._reloadQueue;
    await store._writeQueue;
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual([a]);
    expect(getStorageData().quicklinksDockPins).toEqual([a, b]);
    await expect(store.addItem(item(c))).rejects.toThrow();

    const reload = vi.spyOn(store, '_reloadDataFromStorage');
    triggerStorageChange({ quicklinksChunkSet_unpublished_0: { newValue: {} } });
    expect(reload).not.toHaveBeenCalled();
    setStorageData({ ...nextLayout, [manifest]: [chunk] });
    triggerStorageChange({ [manifest]: { newValue: [chunk] } });
    await store._reloadQueue;
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual([a]);

    const entities = { [a]: item(a, 'Updated A'), [b]: item(b) };
    setStorageData({ ...nextLayout, [manifest]: [chunk], [chunk]: entities });
    triggerStorageChange({ [chunk]: { newValue: entities } });
    await store._reloadQueue;
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual([a, b]);
    expect(store.getItem(a).title).toBe('Updated A');
});

it.runIf(IS_SAFARI)('keeps Safari superseding layout changes when an earlier settings read is in flight', async () => {
    const initial = {
        quicklinksItems: [photo, settings, a],
        quicklinksDockPins: [a],
        [a]: item(a)
    };
    await initStore(initial);
    const { browserServices } = await import('../scripts/platform/browser-services.js');
    const raw = chrome.storage.sync;
    const get = raw.get.bind(raw);
    let release;
    vi.spyOn(raw, 'get').mockImplementationOnce(async (keys) => {
        const captured = await get(keys);
        await new Promise((resolve) => { release = resolve; });
        return captured;
    });
    const settingsRead = browserServices.storage.sync.get({ quicklinksEnabled: true });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    setStorageData({
        ...initial,
        quicklinksItems: [photo, settings, a, b],
        quicklinksDockPins: [b, a],
        [b]: item(b)
    });
    const edit = store.updateItem(a, { title: 'Edited' });
    release();
    await Promise.all([settingsRead, edit]);
    expect(getStorageData().quicklinksItems).toEqual([photo, settings, a, b]);
    expect(getStorageData().quicklinksDockPins).toEqual([b, a]);
    expect(store.getItem(a).title).toBe('Edited');
});

it.runIf(IS_SAFARI)('hydrates Safari edits from persisted entities, without rereading a paginated layout', async () => {
    const seed = {
        quicklinksItems: [photo, settings, a, '__PAGE_BREAK__', b],
        quicklinksDockPins: [a],
        [a]: item(a, 'Old A'),
        [b]: item(b)
    };
    await initStore(seed);
    setStorageData({ ...seed, [a]: item(a, 'New A') });
    const load = vi.spyOn(store, '_loadItemsData');
    await store.updateItem(b, { title: 'Edited B' });
    expect(load).not.toHaveBeenCalled();
    expect(store.getItem(a).title).toBe('New A');
    expect(store.getPage(1).map(({ _id }) => _id)).toEqual([b]);
    const lastWrite = chrome.storage.sync.set.mock.calls.at(-1)[0];
    expect(Object.keys(lastWrite).filter((key) => key.startsWith(SYNC_DOC_KEYS.quicklinksEntitiesPrefix))).toHaveLength(1);
});

it('reorders only surviving Dock pins and leaves concurrently inserted pins in their slots', async () => {
    const ids = [a, b, c];
    const entities = Object.fromEntries(ids.map((id) => [id, item(id)]));
    const seed = {
        quicklinksItems: [photo, settings, ...ids],
        quicklinksDockPins: [a, b, settings],
        ...(IS_SAFARI ? entities : chromeSet('first', entities))
    };
    await initStore(seed);
    setStorageData({ ...seed, quicklinksDockPins: [a, c, settings] });
    await store.reorderDock([settings, b, a]);
    expect(getStorageData().quicklinksDockPins).toEqual([settings, c, a]);
    expect(store.dockPins).toEqual([settings, c, a]);
});

it('updates a title-derived fallback without replacing the favicon request', async () => {
    const fixture = await freshDockWithMocks();
    dock = fixture.dock;
    const { store: dockStore } = fixture;
    const favicon = await import('../scripts/shared/favicon.js');
    vi.spyOn(favicon, 'setImageSrcWithFallback').mockImplementation((_img, _urls, fallback) => fallback());
    mountDockDom();
    dock.init();
    const el = dock.list.querySelector('[data-id="id-1"]');
    const image = el.querySelector('img');
    expect(el.querySelector('.icon-auto-fallback').textContent).toBe('A');
    const items = dockStore.getDockItems();
    dockStore.getDockItems.mockReturnValue([{ ...items[0], title: 'Zebra' }, items[1]]);
    dock._render();
    expect(el.querySelector('.icon-auto-fallback').textContent).toBe('Z');
    expect(el.querySelector('img')).toBe(image);
});

it('reapplies settled magnifier styles after drag cleanup clears the DOM', async () => {
    const fixture = await freshDockWithMocks();
    dock = fixture.dock;
    mountDockDom();
    dock.init();
    const el = dock.list.querySelector('[data-id="id-1"]');
    dock._magnifierParams = { baseIconSize: 48, baseWidth: 57.6, baseRadiusRatio: 0.2 };
    dock._magnifierSprings.set(el, { tick: () => ({ value: 72, settled: true }) });
    dock._tickMagnifier(1);
    expect(el.style.getPropertyValue('--ql-icon-size')).toBe('60.000px');
    dock._cleanupAfterDragEnd({ item: el });
    expect(el.style.getPropertyValue('--ql-icon-size')).toBe('');
    dock._tickMagnifier(2);
    expect(el.style.getPropertyValue('--ql-icon-size')).toBe('60.000px');
    expect(el.style.zIndex).not.toBe('');
});

it.runIf(!IS_SAFARI)('does not replace a Chrome active set that arrives before its layout on cold start', async () => {
    const active = chromeSet('incoming', { [a]: item(a) });
    await initStore(active);
    expect(chrome.storage.sync.set).not.toHaveBeenCalled();
    expect(getStorageData().quicklinksActiveSet).toBe('incoming');

    const layout = [photo, settings, a];
    setStorageData({ ...active, quicklinksItems: layout, quicklinksDockPins: [a] });
    triggerStorageChange({ quicklinksItems: { newValue: layout } });
    await store._reloadQueue;
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual([a]);
});

it('creates a late fallback with the current title, not the request-time title', async () => {
    const fixture = await freshDockWithMocks();
    dock = fixture.dock;
    const { store: dockStore } = fixture;
    const favicon = await import('../scripts/shared/favicon.js');
    const requests = [];
    vi.spyOn(favicon, 'setImageSrcWithFallback').mockImplementation((_img, _urls, show) => requests.push(show));
    mountDockDom();
    dock.init();
    const items = dockStore.getDockItems();
    dockStore.getDockItems.mockReturnValue([{ ...items[0], title: 'Zebra' }, items[1]]);
    dock._render();
    expect(requests).toHaveLength(2);
    requests[0]();
    expect(dock.list.querySelector('[data-id="id-1"] .icon-auto-fallback').textContent).toBe('Z');
});

it('restores the Dock DOM when a drop write fails without changing the cached store order', async () => {
    const fixture = await freshDockWithMocks();
    dock = fixture.dock;
    mountDockDom();
    dock.init();
    const itemEl = dock.list.querySelector('[data-id="id-1"]');
    dock.list.append(itemEl);
    fixture.store.reorderDock.mockRejectedValueOnce(new Error('sync unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await dock._syncOrderFromDom();
    dock._render();
    expect(Array.from(dock.list.children, (node) => node.dataset.id)).toEqual(['id-1', 'id-2']);
    expect(dock.list.firstElementChild).toBe(itemEl);
    expect(warn).toHaveBeenCalledWith('[Dock] Reorder failed:', expect.any(Error));
});

it.runIf(!IS_SAFARI)('does not delete an incoming Dock pin that sync delivers before its entity', async () => {
    const previous = {
        quicklinksItems: [photo, settings, a],
        quicklinksDockPins: [a],
        ...chromeSet('previous', { [a]: item(a) })
    };
    await initStore(previous);
    const pins = [a, b];
    setStorageData({ ...previous, quicklinksDockPins: pins });
    triggerStorageChange({ quicklinksDockPins: { newValue: pins } });
    await Promise.resolve();
    await store._writeQueue;
    expect(getStorageData().quicklinksDockPins).toEqual(pins);
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual([a]);

    const incoming = {
        quicklinksItems: [photo, settings, a, b],
        quicklinksDockPins: pins,
        ...chromeSet('incoming', { [a]: item(a), [b]: item(b) })
    };
    setStorageData(incoming);
    triggerStorageChange({
        quicklinksActiveSet: { newValue: 'incoming' },
        quicklinksItems: { newValue: incoming.quicklinksItems }
    });
    await store._reloadQueue;
    expect(store.getDockItems().map(({ _id }) => _id)).toEqual(pins);
});
