import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { IS_SAFARI } from '../scripts/platform/target.js';
import {
    SYNC_DOC_KEYS,
    SYNC_SHARDS,
    getQuicklinksEntityShardKey,
    stableShardIndex
} from '../scripts/platform/storage-model.js';
import { freshDockWithMocks, mountDockDom } from './dock-test-helpers.js';
import { getStorageData, setStorageData, triggerStorageChange } from './setup.js';

const photos = '__SYSTEM_PHOTOS__';
const settings = '__SYSTEM_SETTINGS__';
const a = 'qlink_review_a';
const b = 'qlink_review_b';
const c = 'qlink_review_c';
const link = (id, title = id) => ({ _id: id, title, url: `https://example.test/${id}` });
const manifestKey = (id) => `quicklinksChunkSet_${id}_index`;
const chunkKey = (id, index = 0) => `quicklinksChunkSet_${id}_${index}`;
const chromeChunks = (id, entities) => ({
    [manifestKey(id)]: [chunkKey(id)],
    [chunkKey(id)]: entities
});
const shardKey = (id) =>
    getQuicklinksEntityShardKey(stableShardIndex(id, SYNC_SHARDS.quicklinksEntities));
const visibleIds = (store) => store.getDockItems().map(({ _id }) => _id);
const originalStorageGet = chrome.storage.sync.get.getMockImplementation();
const originalStorageSet = chrome.storage.sync.set.getMockImplementation();
let store;
let dock;
const dialogListeners = [];

function seed(ids = [a, b], pins = [a], extra = {}) {
    const entities = Object.fromEntries(ids.map((id) => [id, link(id)]));
    return {
        quicklinksItems: [photos, settings, ...ids],
        quicklinksDockPins: pins,
        ...(IS_SAFARI
            ? entities
            : { quicklinksActiveSet: 'initial', ...chromeChunks('initial', entities) }),
        ...extra
    };
}

async function importStore(initial) {
    setStorageData(initial);
    ({ store } = await import('../scripts/domains/quicklinks/store.js'));
    return store;
}

async function ready(initial = seed()) {
    await importStore(initial);
    await store.init();
    await store._writeQueue;
    return store;
}

function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

afterEach(() => {
    for (const [type, listener, options] of dialogListeners.splice(0)) {
        window.removeEventListener(type, listener, options);
    }
    dock?.destroy();
    store?.destroy();
    store = dock = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    chrome.storage.sync.get.mockImplementation(originalStorageGet);
    chrome.storage.sync.set.mockImplementation(originalStorageSet);
    for (const path of [
        '../scripts/domains/quicklinks/store.js',
        '../scripts/domains/quicklinks/dock.js',
        '../scripts/domains/quicklinks/launchpad.js',
        '../scripts/domains/quicklinks/context-menu.js',
        '../scripts/libs/sortable-loader.js',
        '../scripts/shared/favicon.js',
        '../scripts/platform/icon-cache.js'
    ])
        vi.doUnmock(path);
    document.body.replaceChildren();
    vi.resetModules();
});

it.runIf(!IS_SAFARI)(
    'does not collect another device’s staged Chrome chunks during a local publish',
    async () => {
        const incoming = chromeChunks('incoming', { [a]: link(a, 'Remote title'), [b]: link(b) });
        await ready({ ...seed(), ...incoming });
        await store.updateItem(b, { title: 'Local edit' });
        expect(getStorageData()[manifestKey('incoming')]).toEqual(
            incoming[manifestKey('incoming')]
        );
        expect(getStorageData()[chunkKey('incoming')]).toEqual(incoming[chunkKey('incoming')]);

        await chrome.storage.sync.set({ quicklinksActiveSet: 'incoming' });
        triggerStorageChange({ quicklinksActiveSet: { newValue: 'incoming' } });
        await store._reloadQueue;
        expect(store.getItem(a)?.title).toBe('Remote title');
    }
);

it.runIf(!IS_SAFARI)(
    'removes its own staged Chrome chunks when pointer publication is rejected',
    async () => {
        await ready();
        const raw = chrome.storage.sync;
        const set = raw.set.getMockImplementation();
        const stagedKeys = [];
        vi.spyOn(raw, 'set').mockImplementation(async (patch) => {
            if (patch.quicklinksActiveSet) throw new Error('sync unavailable at publish');
            stagedKeys.push(...Object.keys(patch));
            return set(patch);
        });

        await expect(store.updateItem(a, { title: 'Unsaved' })).rejects.toThrow('sync unavailable');
        expect(stagedKeys.length).toBeGreaterThan(0);
        const persisted = getStorageData();
        expect(persisted.quicklinksActiveSet).toBe('initial');
        expect(persisted[chunkKey('initial')][a].title).toBe(a);
        expect(stagedKeys.filter((key) => Object.hasOwn(persisted, key))).toEqual([]);
    }
);

it.runIf(!IS_SAFARI)(
    'rejects an import before staging when the two Chrome generations exceed peak quota',
    async () => {
        const ids = Array.from({ length: 8 }, (_, index) => `qlink_review_existing_${index}`);
        const chunks = ids.map((_, index) => chunkKey('initial', index));
        await ready({
            ...seed(ids, [ids[0]]),
            [manifestKey('initial')]: chunks,
            ...Object.fromEntries(
                ids.map((id, index) => [
                    chunks[index],
                    {
                        [id]: { ...link(id), icon: `data:image/png;base64,${'a'.repeat(6500)}` }
                    }
                ])
            )
        });
        const raw = chrome.storage.sync;
        const set = raw.set.getMockImplementation();
        const bytes = (data) =>
            Object.entries(data).reduce(
                (total, [key, value]) =>
                    total + new TextEncoder().encode(key + JSON.stringify(value)).length,
                0
            );
        const before = getStorageData();
        vi.spyOn(raw, 'set')
            .mockClear()
            .mockImplementation(async (patch) => {
                if (bytes({ ...getStorageData(), ...patch }) > 102400)
                    throw new Error('QUOTA_BYTES');
                return set(patch);
            });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const result = await store.bulkAddItems([{ pageIndex: 0, items: [link(c)] }]);
        expect(result).toMatchObject({
            status: 'failed',
            success: 0,
            errorCode: 'SYNC_QUOTA_EXCEEDED'
        });
        expect(raw.set).not.toHaveBeenCalled();
        expect(getStorageData()).toEqual(before);
    }
);

it('keeps newer pins and tags when an earlier layout refresh finishes late', async () => {
    const initial = seed([a, b], [a], { quicklinksTags: ['first'] });
    await ready(initial);
    const raw = chrome.storage.sync;
    const get = raw.get.getMockImplementation();
    const captured = deferred();
    const release = deferred();
    vi.spyOn(raw, 'get').mockImplementation(async (keys) => {
        const data = await get(keys);
        if (keys === null) {
            captured.resolve();
            await release.promise;
        }
        return data;
    });

    try {
        const changeKey = IS_SAFARI ? shardKey(a) : 'quicklinksActiveSet';
        triggerStorageChange({
            [changeKey]: { newValue: IS_SAFARI ? { [a]: link(a) } : 'initial' }
        });
        await captured.promise;

        setStorageData({ ...initial, quicklinksDockPins: [b], quicklinksTags: ['new'] });
        triggerStorageChange({
            quicklinksDockPins: { oldValue: [a], newValue: [b] },
            quicklinksTags: { oldValue: ['first'], newValue: ['new'] }
        });
    } finally {
        release.resolve();
    }
    await store._reloadQueue;
    expect(visibleIds(store)).toEqual([b]);
    expect(store.getTags()).toEqual(['new']);
});

it('does not clear a known good quicklinks view on a failed storage refresh', async () => {
    await ready();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(chrome.storage.sync, 'get').mockRejectedValueOnce(new Error('temporary sync failure'));
    const changeKey = IS_SAFARI ? shardKey(a) : 'quicklinksActiveSet';
    triggerStorageChange({ [changeKey]: { newValue: IS_SAFARI ? { [a]: link(a) } : 'initial' } });
    await store._reloadQueue;
    expect(visibleIds(store)).toEqual([a]);
    expect(store.getItem(b)).toMatchObject({ title: b });
});

it('does not let a delayed read roll back a completed local edit in the same tab', async () => {
    await ready();
    const captured = deferred();
    const release = deferred();
    vi.spyOn(chrome.storage.sync, 'get').mockImplementationOnce(async (keys) => {
        const data = await originalStorageGet(keys);
        captured.resolve();
        await release.promise;
        return data;
    });
    const changeKey = IS_SAFARI ? shardKey(a) : 'quicklinksActiveSet';
    triggerStorageChange({ [changeKey]: { newValue: IS_SAFARI ? { [a]: link(a) } : 'initial' } });
    try {
        await captured.promise;
        await store.updateItem(a, { title: 'Saved' });
        expect(store.getItem(a)?.title).toBe('Saved');
    } finally {
        release.resolve();
    }
    await store._reloadQueue;
    expect(store.getItem(a)?.title).toBe('Saved');
});

it.runIf(IS_SAFARI)(
    'does not erase a Safari pin whose entity shard has not synced on cold start',
    async () => {
        const initial = seed([a, b], [a, b]);
        delete initial[b];
        await ready(initial);
        expect(getStorageData().quicklinksDockPins).toEqual([a, b]);
        expect(visibleIds(store)).toEqual([a]);

        const shard = { ...chrome.storage.sync._data[shardKey(b)], [b]: link(b) };
        await chrome.storage.sync.set({ [shardKey(b)]: shard });
        triggerStorageChange({ [shardKey(b)]: { newValue: shard } });
        await store._reloadQueue;
        expect(visibleIds(store)).toEqual([a, b]);
    }
);

it('checks the latest capacity while processing queued quicklink pins', async () => {
    await ready(seed([a, b, c], [a], { quicklinksDockCount: 2 }));
    const [first, second] = await Promise.all([store.pinToDock(b), store.pinToDock(c)]);
    expect(first?.ok).toBe(true);
    expect(second).toEqual({ ok: false, reason: 'full' });
    expect(getStorageData().quicklinksDockPins).toEqual([a, b]);
});

it('rebases a Launchpad drop that includes an item already deleted from another tab', async () => {
    await ready(seed([a, b, c], [a]));
    setStorageData(seed([a, c], [a]));
    await store.reorderFromDom([[photos, settings, c, b, a]]);
    expect(getStorageData().quicklinksItems).toEqual([photos, settings, c, a]);
    await expect(
        store.addItem({ title: 'Next edit', url: 'https://example.test/next' })
    ).resolves.toMatchObject({ title: 'Next edit' });
});

it.runIf(!IS_SAFARI)(
    'does not publish an incomplete Chrome layout when a stale folder action releases a deleted child',
    async () => {
        const folder = 'qfolder_review';
        const folderWith = (children) => ({
            _id: folder,
            type: 'folder',
            title: 'Folder',
            children
        });
        const initial = {
            ...seed([folder], [photos]),
            ...chromeChunks('initial', { [folder]: folderWith([a, b]), [a]: link(a), [b]: link(b) })
        };
        await ready(initial);
        const remote = {
            ...initial,
            quicklinksActiveSet: 'remote',
            ...chromeChunks('remote', { [folder]: folderWith([a]), [a]: link(a) })
        };
        setStorageData(remote);
        await expect(store.removeFromFolder(folder, b)).rejects.toThrow(
            'missing quicklink entities'
        );
        expect(getStorageData()).toEqual(remote);
        await expect(store.addItem(link(c))).resolves.toMatchObject({ _id: c });
    }
);

it('does not let an obsolete persisted commit replace the newer view already read by another sync event', async () => {
    await ready();
    const raw = chrome.storage.sync;
    const set = raw.set.getMockImplementation();
    const published = deferred();
    const release = deferred();
    vi.spyOn(raw, 'set').mockImplementation(async (patch) => {
        await set(patch);
        if (IS_SAFARI ? Object.hasOwn(patch, shardKey(a)) : patch.quicklinksActiveSet) {
            published.resolve();
            await release.promise;
        }
    });

    const saving = store.updateItem(a, { title: 'Local' });
    try {
        await published.promise;
        if (IS_SAFARI) {
            const shard = { ...raw._data[shardKey(a)], [a]: link(a, 'Newer') };
            raw._data[shardKey(a)] = shard;
            triggerStorageChange({ [shardKey(a)]: { newValue: shard } });
        } else {
            const newer = chromeChunks('newer', { [a]: link(a, 'Newer'), [b]: link(b) });
            Object.assign(raw._data, newer, { quicklinksActiveSet: 'newer' });
            triggerStorageChange({ quicklinksActiveSet: { newValue: 'newer' } });
        }
        await store._reloadQueue;
        expect(store.getItem(a)?.title).toBe('Newer');
    } finally {
        release.resolve();
    }
    await saving;
    expect(store.getItem(a)?.title).toBe('Newer');
});

it('does not replace a Sortable-chosen Dock node before the gesture either starts or releases', async () => {
    const fixture = await freshDockWithMocks();
    dock = fixture.dock;
    mountDockDom();
    dock.init();
    await vi.waitFor(() => expect(fixture.getCapturedConfig()).toBeTruthy());
    const config = fixture.getCapturedConfig();
    const [first, second] = fixture.store.getDockItems();
    const node = dock.list.firstElementChild;
    config.onChoose({ item: node });
    fixture.store.getDockItems.mockReturnValue([second]);
    dock._render(); // an already scheduled RAF runs between choose and start
    expect(node.isConnected).toBe(true);
    config.onUnchoose({ item: node }); // pointerup before the drag threshold, no onEnd
    await vi.waitFor(() => expect(node.isConnected).toBe(false));
    expect(dock.list.firstElementChild.dataset.id).toBe(second._id);
    expect(first._id).toBe('id-1');
});

it('activates a Dock item on the first click after typing in search', async () => {
    const fixture = await freshDockWithMocks();
    dock = fixture.dock;
    mountDockDom();
    const { modalLayer } = await import('../scripts/platform/modal-layer.js');
    document.body.insertAdjacentHTML('afterbegin', '<div class="search-container"><input></div>');
    modalLayer.init();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
        dock.init();
        document.querySelector('.search-container input').focus();
        const target = dock.list.querySelector('.quicklink-item .quicklink-icon');
        expect(target).not.toBeNull();
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
        expect(open).toHaveBeenCalledExactlyOnceWith(
            'https://x.example',
            '_blank',
            'noopener,noreferrer'
        );
    } finally {
        modalLayer.destroy();
    }
});

it('retains the latest magnifier styles after a cancelled Sortable choice', async () => {
    const fixture = await freshDockWithMocks();
    dock = fixture.dock;
    mountDockDom();
    dock.init();
    await vi.waitFor(() => expect(fixture.getCapturedConfig()).toBeTruthy());
    const config = fixture.getCapturedConfig();
    const node = dock.list.firstElementChild;
    dock._magnifierParams = { baseIconSize: 48, baseWidth: 48, baseRadiusRatio: 0.2 };
    let width = 60;
    dock._magnifierSprings.set(node, { tick: () => ({ value: width, settled: true }) });
    dock._tickMagnifier(1);
    config.onChoose({ item: node });
    width = 70;
    dock._tickMagnifier(2);
    expect(node.style.getPropertyValue('--ql-icon-size')).toBe('70.000px');
    config.onUnchoose({ item: node });
    expect(node.style.getPropertyValue('--ql-icon-size')).toBe('70.000px');
    expect(node.style.getPropertyValue('--ql-icon-radius')).toBe('14.000px');
});

async function mountEditor({ getCachedIcon = async () => null } = {}) {
    const html = readFileSync('newtab.html', 'utf8');
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    document.body.append(parsed.getElementById('quicklinkDialogOverlay'));
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline test')));
    vi.doMock('../scripts/domains/quicklinks/dock.js', () => ({ dock: { init() {} } }));
    vi.doMock('../scripts/domains/quicklinks/launchpad.js', () => ({
        launchpad: { init() {}, resumeFromPaused() {} }
    }));
    vi.doMock('../scripts/domains/quicklinks/context-menu.js', () => ({
        contextMenu: { init() {} }
    }));
    vi.doMock('../scripts/platform/icon-cache.js', () => ({
        iconCache: {
            init: async () => {},
            subscribeToStore() {},
            get: getCachedIcon,
            isInNegativeCache: () => true,
            isStale: () => false,
            refreshIcon: async () => false,
            addToNegativeCache() {}
        }
    }));
    const { initQuickLinks } = await import('../scripts/domains/quicklinks/index.js');
    const add = window.addEventListener.bind(window);
    const spy = vi.spyOn(window, 'addEventListener').mockImplementation((...args) => {
        dialogListeners.push(args);
        add(...args);
    });
    try {
        await initQuickLinks();
    } finally {
        spy.mockRestore();
    }
    return (id) => document.getElementById(`quicklink${id}`);
}

it('finishes a pending edit against its original link without closing or unpinning a new dialog', async () => {
    await importStore(seed([a, b], [a, b]));
    const el = await mountEditor();
    const published = deferred();
    const release = deferred();
    const raw = chrome.storage.sync;
    const set = raw.set.getMockImplementation();
    let paused = false;
    vi.spyOn(raw, 'set').mockImplementation(async (patch) => {
        if (
            !paused &&
            (IS_SAFARI ? Object.hasOwn(patch, shardKey(a)) : patch.quicklinksActiveSet)
        ) {
            paused = true;
            published.resolve();
            await release.promise;
        }
        return set(patch);
    });

    window.dispatchEvent(new CustomEvent('quicklink:edit', { detail: store.getItem(a) }));
    el('TitleInput').value = 'Edited A';
    el('DockCheckbox').checked = false;
    el('SaveBtn').click();
    try {
        await published.promise;
        el('CancelBtn').click();
        window.dispatchEvent(new CustomEvent('quicklink:edit', { detail: store.getItem(b) }));
        expect(el('TitleInput').value).toBe(b);
    } finally {
        release.resolve();
    }
    await vi.waitFor(() => expect(store.getItem(a)?.title).toBe('Edited A'));
    await store._writeQueue;
    expect(getStorageData().quicklinksDockPins).toEqual([b]);
    expect(el('DialogOverlay').classList.contains('active')).toBe(true);
    expect(el('TitleInput').value).toBe(b);
});

it('keeps another tab’s URL and pin changes when a stale editor saves only the title', async () => {
    const initial = seed([a, b], [a]);
    await importStore(initial);
    const el = await mountEditor();
    window.dispatchEvent(new CustomEvent('quicklink:edit', { detail: store.getItem(a) }));

    const newUrl = 'https://example.test/moved';
    const remoteItem = { ...link(a), url: newUrl };
    if (IS_SAFARI) {
        setStorageData({ ...initial, [a]: remoteItem, quicklinksDockPins: [b] });
    } else {
        setStorageData({
            ...initial,
            quicklinksDockPins: [b],
            quicklinksActiveSet: 'remote',
            ...chromeChunks('remote', { [a]: remoteItem, [b]: link(b) })
        });
    }

    el('TitleInput').value = 'My title';
    el('SaveBtn').click();
    await vi.waitFor(() => expect(el('DialogOverlay').classList.contains('active')).toBe(false));
    expect(store.getItem(a)).toMatchObject({ title: 'My title', url: newUrl });
    expect(getStorageData().quicklinksDockPins).toEqual([b]);
});

it('cancels an in-flight preview when the user closes the editor instead of acquiring a hidden blob', async () => {
    const customIcon = 'https://example.test/icon.png';
    const initial = seed([a], [a]);
    const entity = { ...link(a), icon: customIcon };
    if (IS_SAFARI) initial[a] = entity;
    else initial[chunkKey('initial')][a] = entity;
    await importStore(initial);
    const cacheRead = deferred();
    const release = deferred();
    const create = vi
        .spyOn(URL, 'createObjectURL')
        .mockReturnValue('blob:closed-quicklink-preview');
    const el = await mountEditor({
        getCachedIcon: async () => {
            cacheRead.resolve();
            return release.promise;
        }
    });
    window.dispatchEvent(new CustomEvent('quicklink:edit', { detail: store.getItem(a) }));
    await cacheRead.promise;
    el('CancelBtn').click();
    release.resolve({ blob: new Blob(['cached icon']), sourceUrl: customIcon });
    await Promise.resolve();
    await Promise.resolve();
    expect(el('PreviewIcon').querySelector('img')).toBeNull();
    expect(create).not.toHaveBeenCalled();
});
