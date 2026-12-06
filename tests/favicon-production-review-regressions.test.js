import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IS_SAFARI } from '../scripts/platform/target.js';
import { buildIconCacheKey } from '../scripts/shared/text.js';
import {
    LOCAL_DOC_KEYS,
    SYNC_DOC_KEYS,
    getFavoritesRemoteShardKey
} from '../scripts/platform/storage-model.js';
import { triggerStorageChange } from './setup.js';

const page = 'https://example.test/';
const png = (name) => new Response(name.repeat(32), { headers: { 'content-type': 'image/png' } });
const html = (markup) => new Response(markup, { headers: { 'content-type': 'text/html' } });
const icon = (label = 'good png') => new Blob([label.repeat(32)], { type: 'image/png' });
const disposers = [];

beforeEach(() => vi.resetModules());
afterEach(() => {
    for (const dispose of disposers.splice(0).reverse()) dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});

async function chromeDiscovery(resources) {
    const listeners = [];
    const send = (message) =>
        new Promise((resolve) => {
            let asynchronous = false;
            for (const listener of listeners)
                asynchronous = listener(message, {}, resolve) || asynchronous;
            if (!asynchronous) resolve(undefined);
        });
    vi.stubGlobal('chrome', {
        ...chrome,
        runtime: {
            id: 'test',
            getURL: (path) => `chrome-extension://test/${path.replace(/^\//, '')}`,
            getContexts: async () => [{}],
            onMessage: { addListener: (listener) => listeners.push(listener) },
            sendMessage: send
        },
        offscreen: { createDocument: vi.fn(), closeDocument: vi.fn() }
    });
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url) => resources[url]?.() || new Response(null, { status: 404 }))
    );
    vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => ({ width: 128, height: 128, close() {} }))
    );
    vi.stubGlobal(
        'Image',
        class {
            naturalWidth = 128;
            naturalHeight = 128;
            set src(_url) {
                queueMicrotask(() => this.onload?.());
            }
        }
    );
    await import('../scripts/platform/favicon-offscreen.js');
    const { registerFaviconWorker } = await import('../scripts/platform/favicon-worker.js');
    registerFaviconWorker();
    return send({ type: 'discoverIcon', url: page });
}

it.skipIf(IS_SAFARI)(
    'finds declared icons after a literal head closing tag in an inline script',
    async () => {
        vi.useFakeTimers();
        const logo = `${page}declared.png`;
        await expect(
            chromeDiscovery({
                [page]: () =>
                    html(
                        '<head><script>const template = "</head>";</script><link rel="icon" href="/declared.png"></head>'
                    ),
                [logo]: () => png('declared')
            })
        ).resolves.toMatchObject({ success: true, meta: { sourceUrl: logo } });
    }
);

it.skipIf(IS_SAFARI)(
    'checks a later declared SVG that can outrank its first good batch',
    async () => {
        vi.useFakeTimers();
        const svg = `${page}vector.svg`;
        await expect(
            chromeDiscovery({
                [page]: () =>
                    html(
                        '<head><link rel="icon" href="/raster.png" sizes="128x128"><link rel="icon" href="/vector.svg" sizes="32x32"></head>'
                    ),
                [`${page}raster.png`]: () => png('raster'),
                [svg]: () =>
                    new Response(
                        '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"/>',
                        {
                            headers: { 'content-type': 'image/svg+xml' }
                        }
                    )
            })
        ).resolves.toMatchObject({ success: true, meta: { sourceUrl: svg } });
    }
);

it('resolves site-declared icons and manifests against the document base', async () => {
    vi.useFakeTimers();
    const logo = `${page}app/icons/brand.png`;
    const manifest = `${page}app/site.webmanifest`;
    const resources = {
        [page]: () =>
            html(
                '<head><base href="/app/"><link rel="manifest" href="site.webmanifest"><link rel="icon" href="icons/brand.png"></head>'
            ),
        [logo]: () => png('brand'),
        [manifest]: () =>
            new Response('{"icons":[{"src":"secondary.png","sizes":"64x64"}]}', {
                headers: { 'content-type': 'application/manifest+json' }
            })
    };
    if (IS_SAFARI) {
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url) => resources[url]?.() || new Response(null, { status: 404 }))
        );
        const { discoverFaviconUrlCandidates } = await import('../scripts/shared/favicon.js');
        await expect(discoverFaviconUrlCandidates(page)).resolves.toEqual([
            `${page}app/secondary.png`,
            logo
        ]);
    } else {
        await expect(chromeDiscovery(resources)).resolves.toMatchObject({
            success: true,
            meta: { sourceUrl: logo }
        });
        expect(fetch).toHaveBeenCalledWith(manifest, expect.anything());
    }
});

// Only the browser's IndexedDB boundary is simulated. The app's IDB helpers,
// connection lifecycle, read/commit callbacks and cache logic are exercised.
function installIconDb() {
    const records = new Map();
    const db = { close: vi.fn(), transaction: vi.fn(() => new Transaction()) };
    class Transaction {
        objectStore() {
            const request = (operation) => {
                const event = {};
                queueMicrotask(() => {
                    event.result = operation();
                    event.onsuccess?.();
                    queueMicrotask(() => this.oncomplete?.());
                });
                return event;
            };
            return {
                get: (key) => request(() => records.get(key)),
                getAllKeys: () => request(() => [...records.keys()]),
                put: (entry) => request(() => records.set(entry.cacheKey, { ...entry })),
                delete: (key) => request(() => records.delete(key))
            };
        }
    }
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.stubGlobal('IDBTransaction', Transaction);
    vi.stubGlobal('indexedDB', {
        open() {
            const request = { result: db };
            queueMicrotask(() => request.onsuccess?.());
            return request;
        }
    });
    return db;
}

async function openCaches() {
    const db = installIconDb();
    const { iconCache, IconCacheManager } = await import('../scripts/platform/icon-cache.js');
    const peer = new IconCacheManager();
    disposers.push(() => {
        iconCache.destroy();
        peer.destroy();
    });
    return { db, iconCache, peer };
}

it('displays a cache hit after another tab populates a previously failed favicon', async () => {
    const { iconCache, peer } = await openCaches();
    const cachedUrl = `${page}site-declared.png`;
    const cacheKey = buildIconCacheKey(page);
    const { releaseFaviconImage, setImageSrcWithFallback } =
        await import('../scripts/shared/favicon.js');
    const first = document.createElement('img');
    setImageSrcWithFallback(first, [], undefined, { cacheKey });
    disposers.push(() => releaseFaviconImage(first));
    await vi.waitFor(() => expect(iconCache.isInNegativeCache(cacheKey)).toBe(true));
    expect(await peer.set(cacheKey, icon(), cachedUrl)).toBe(true);

    const { createIconElement } = await import('../scripts/domains/quicklinks/icon-renderer.js');
    const img = createIconElement({ url: page }, 'quicklink').querySelector('img');
    disposers.push(() => releaseFaviconImage(img));
    await vi.waitFor(() => expect(img.src).toMatch(/^blob:/));
});

it('shows a placeholder and advances past a still-pending direct image request', async () => {
    vi.useFakeTimers();
    await openCaches();
    chrome.runtime.sendMessage.mockResolvedValue(undefined);
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 404 }))
    );
    const { getFaviconUrlCandidates, releaseFaviconImage } =
        await import('../scripts/shared/favicon.js');
    const { createIconElement } = await import('../scripts/domains/quicklinks/icon-renderer.js');
    const slot = createIconElement({ url: page, title: 'Example' }, 'quicklink');
    const image = slot.querySelector('img');
    disposers.push(() => releaseFaviconImage(image));
    const [slow, ready] = getFaviconUrlCandidates(page);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    expect(image.src).toBe(slow);
    await vi.advanceTimersByTimeAsync(3000);
    expect(image.src).toBe(ready);
    expect(slot.querySelector('.icon-auto-fallback')).not.toBeNull();
    Object.defineProperty(image, 'naturalWidth', { value: 128 });
    image.dispatchEvent(new Event('load'));
    expect(image.style.display).toBe('');
    expect(slot.querySelector('.icon-auto-fallback')).toBeNull();
});

it('keeps an icon when an undo restores its quick link during the IndexedDB prune scan', async () => {
    const { iconCache } = await openCaches();
    const item = { url: page };
    const cacheKey = buildIconCacheKey(page);
    expect(await iconCache.set(cacheKey, icon(), `${page}brand.png`)).toBe(true);
    const items = [];
    const pruning = iconCache.pruneUnreferencedQuicklinkIcons({ getAllItemsFlat: () => items });
    items.push(item);
    expect(await pruning).toBe(0);
    expect(await iconCache.get(cacheKey)).toMatchObject({ sourceUrl: `${page}brand.png` });
});

it('uses IndexedDB again after repeated transient transaction failures recover', async () => {
    vi.useFakeTimers();
    const { db, iconCache } = await openCaches();
    const key = buildIconCacheKey(page);
    const url = `${page}brand.png`;
    expect(await iconCache.set(key, icon(), url)).toBe(true);
    const error = new DOMException(
        'The database connection is temporarily unavailable',
        'InvalidStateError'
    );
    db.transaction
        .mockImplementationOnce(() => {
            throw error;
        })
        .mockImplementationOnce(() => {
            throw error;
        })
        .mockImplementationOnce(() => {
            throw error;
        });
    for (let i = 0; i < 3; i++) expect(await iconCache.get(key)).toBeNull();
    vi.setSystemTime(Date.now() + 60000);
    await iconCache.init();
    expect(await iconCache.get(key)).toMatchObject({ sourceUrl: url });
});

it('keeps the last usable favicon when a manual refresh gets malformed image bytes', async () => {
    const { iconCache } = await openCaches();
    const key = buildIconCacheKey(page);
    const url = `${page}brand.png`;
    expect(await iconCache.set(key, icon('last good image'), url)).toBe(true);
    chrome.runtime.sendMessage.mockResolvedValue({
        success: true,
        data: Array.from(new TextEncoder().encode('broken image bytes'.repeat(4))),
        contentType: 'image/png'
    });
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => png('broken image bytes'))
    );
    vi.stubGlobal(
        'Image',
        class {
            async decode() {
                throw new DOMException('Invalid image data', 'EncodingError');
            }
        }
    );
    await expect(iconCache.refreshIcon(key, [url])).resolves.toBe(false);
    expect(await (await iconCache.get(key)).blob.text()).toBe('last good image'.repeat(32));
});

it.runIf(IS_SAFARI)(
    'preserves both clock settings when a second click overlaps a Safari write',
    async () => {
        const { initClock } = await import('../scripts/domains/clock.js');
        const { browserServices } = await import('../scripts/platform/browser-services.js');
        const raw = chrome.storage.sync;
        document.body.innerHTML = '<button id="clock"></button><button id="date"></button>';
        const clock = await initClock();
        disposers.push(() => clock.destroy());
        let release;
        const delayedCommit = new Promise((resolve) => {
            release = resolve;
        });
        raw.set.mockImplementationOnce(async (docs) => {
            await delayedCommit;
            Object.assign(raw._data, docs);
        });
        try {
            document.getElementById('clock').click();
            await vi.waitFor(() => expect(raw.set).toHaveBeenCalledOnce());
            document.getElementById('date').click();
            await new Promise((resolve) => setTimeout(resolve, 0));
        } finally {
            release();
        }
        await vi.waitFor(() => expect(raw.set).toHaveBeenCalledTimes(2));
        await expect(
            browserServices.storage.sync.get(['clockFormat', 'dateFormat'])
        ).resolves.toEqual({
            clockFormat: '12',
            dateFormat: 'zh'
        });
    }
);

it.runIf(IS_SAFARI)(
    'delivers distinct Safari settings when a newer translation finishes first',
    async () => {
        const { browserServices } = await import('../scripts/platform/browser-services.js');
        const listener = vi.fn();
        disposers.push(browserServices.storage.addChangeListener(listener));
        const key = SYNC_DOC_KEYS.appSettings;
        const first = { showSeconds: false, dateFormat: 'en' };
        const second = { ...first, dateFormat: 'zh' };
        let release;
        chrome.storage.sync.get.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = () => resolve({ [key]: second });
                })
        );
        try {
            triggerStorageChange({
                [key]: { oldValue: { ...first, showSeconds: true }, newValue: first }
            });
            triggerStorageChange({ [key]: { oldValue: first, newValue: second } });
            await vi.waitFor(() =>
                expect(listener).toHaveBeenCalledWith(
                    {
                        dateFormat: { oldValue: 'en', newValue: 'zh' }
                    },
                    'sync'
                )
            );
        } finally {
            release();
        }
        await vi.waitFor(() =>
            expect(listener).toHaveBeenCalledWith(
                {
                    showSeconds: { oldValue: true, newValue: false }
                },
                'sync'
            )
        );
    }
);

it.runIf(IS_SAFARI)('retains cloud settings when an event hydration read fails once', async () => {
    const { browserServices } = await import('../scripts/platform/browser-services.js');
    const listener = vi.fn();
    disposers.push(browserServices.storage.addChangeListener(listener));
    const key = SYNC_DOC_KEYS.appSettings;
    chrome.storage.sync._data[SYNC_DOC_KEYS.cloudConfig] = { apiKeys: { unsplash: 'fixture-key' } };
    chrome.storage.sync.get.mockRejectedValueOnce(new Error('Sync storage briefly unavailable'));
    triggerStorageChange({
        [key]: {
            oldValue: { backgroundSettings: { type: 'unsplash', frequency: 'tabs' } },
            newValue: { backgroundSettings: { type: 'unsplash', frequency: 'day' } }
        }
    });
    await vi.waitFor(() =>
        expect(listener).toHaveBeenCalledWith(
            expect.objectContaining({
                backgroundSettings: expect.objectContaining({
                    newValue: expect.objectContaining({
                        frequency: 'day',
                        apiKeys: expect.objectContaining({ unsplash: 'fixture-key' })
                    })
                })
            }),
            'sync'
        )
    );
});

it.runIf(IS_SAFARI)(
    'still delivers independent fields if a split settings event cannot be hydrated',
    async () => {
        const { browserServices } = await import('../scripts/platform/browser-services.js');
        const listener = vi.fn();
        disposers.push(browserServices.storage.addChangeListener(listener));
        const key = SYNC_DOC_KEYS.appSettings;
        const get = chrome.storage.sync.get;
        const originalGet = get.getMockImplementation();
        get.mockRejectedValue(new Error('Sync storage unavailable'));
        try {
            triggerStorageChange({
                [key]: {
                    oldValue: { showSeconds: true, backgroundSettings: { frequency: 'tabs' } },
                    newValue: { showSeconds: false, backgroundSettings: { frequency: 'day' } }
                }
            });
            await vi.waitFor(() =>
                expect(listener).toHaveBeenCalledWith(
                    {
                        showSeconds: { oldValue: true, newValue: false }
                    },
                    'sync'
                )
            );
        } finally {
            get.mockImplementation(originalGet);
        }
    }
);

it.runIf(IS_SAFARI)(
    'does not call a removed listener when a pending Safari read finishes',
    async () => {
        const { browserServices } = await import('../scripts/platform/browser-services.js');
        const listener = vi.fn();
        disposers.push(browserServices.storage.addChangeListener(listener));
        const key = SYNC_DOC_KEYS.appSettings;
        let release;
        chrome.storage.sync.get.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                })
        );
        triggerStorageChange({
            [key]: { oldValue: { showSeconds: true }, newValue: { showSeconds: false } }
        });
        browserServices.storage.removeChangeListener(listener);
        release({});
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(listener).not.toHaveBeenCalled();
    }
);

it.runIf(IS_SAFARI)(
    'does not replace a newer merged Favorites list with a slow local event',
    async () => {
        const { browserServices } = await import('../scripts/platform/browser-services.js');
        const listener = vi.fn();
        disposers.push(browserServices.storage.addChangeListener(listener));
        const key = LOCAL_DOC_KEYS.localMediaState;
        const shard = getFavoritesRemoteShardKey(0);
        const local = { libraryItems: { local: { id: 'local', kind: 'local' } } };
        const remote = { remote: { id: 'remote', kind: 'remote' } };
        chrome.storage.local._data[key] = local;
        let release;
        chrome.storage.sync.get.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                })
        );
        try {
            triggerStorageChange({ [key]: { oldValue: {}, newValue: local } }, 'local');
            chrome.storage.sync._data[shard] = remote;
            triggerStorageChange({ [shard]: { oldValue: {}, newValue: remote } });
            await vi.waitFor(() =>
                expect(listener.mock.lastCall?.[0]?.libraryItems?.newValue).toEqual({
                    ...local.libraryItems,
                    ...remote
                })
            );
        } finally {
            release({ [shard]: {} });
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(listener.mock.lastCall[0].libraryItems.newValue).toEqual({
            ...local.libraryItems,
            ...remote
        });
    }
);

it.runIf(IS_SAFARI)(
    'keeps Favorites and wallpaper when their local storage commits overlap',
    async () => {
        const { browserServices } = await import('../scripts/platform/browser-services.js');
        const raw = chrome.storage.local;
        const nextItems = { local: { id: 'local', kind: 'local' } };
        let release;
        const delayedCommit = new Promise((resolve) => {
            release = resolve;
        });
        raw.set.mockImplementationOnce(async (docs) => {
            await delayedCommit;
            Object.assign(raw._data, docs);
        });
        const favorite = browserServices.storage.writeLibraryItems(nextItems, 'new-favorite');
        let wallpaper;
        try {
            await vi.waitFor(() => expect(raw.set).toHaveBeenCalledOnce());
            wallpaper = browserServices.storage.local.set({ lastBackgroundColor: '#102030' });
            await new Promise((resolve) => setTimeout(resolve, 0));
        } finally {
            release();
        }
        await Promise.all([favorite, wallpaper]);
        await expect(
            browserServices.storage.local.get(['libraryItems', 'lastBackgroundColor'])
        ).resolves.toEqual({
            libraryItems: nextItems,
            lastBackgroundColor: '#102030'
        });
    }
);

it.runIf(IS_SAFARI)('orders sync remove and clear after a pending write', async () => {
    const { browserServices } = await import('../scripts/platform/browser-services.js');
    const raw = chrome.storage.sync;
    const sync = browserServices.storage.sync;
    let release;
    const delayedCommit = new Promise((resolve) => {
        release = resolve;
    });
    raw.set.mockImplementationOnce(async (docs) => {
        await delayedCommit;
        Object.assign(raw._data, docs);
    });
    const writing = sync.set({ clockFormat: '12' });
    let removing;
    let clearing;
    try {
        await vi.waitFor(() => expect(raw.set).toHaveBeenCalledOnce());
        removing = sync.remove('clockFormat');
        clearing = sync.clear();
        await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
        release();
    }
    await Promise.all([writing, removing, clearing]);
    expect(raw._data).toEqual({});
    await expect(sync.get('clockFormat')).resolves.toEqual({ clockFormat: '24' });
});
