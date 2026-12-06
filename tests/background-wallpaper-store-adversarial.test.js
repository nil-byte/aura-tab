import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getStorageData, setStorageData, triggerStorageChange } from './setup.js';

const QUEUE = 'libraryDownloadQueueV1';
const INDEX = 'aura:bgCacheIndex:v1';
const url = (id) => `https://wallpaper.test/${id}.jpg`;

function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function installCache(entries = new Map()) {
    const keyOf = (request) => (typeof request === 'string' ? request : request.url);
    vi.stubGlobal('caches', {
        open: async () => ({
            keys: async () => [...entries.keys()].map((key) => new Request(key)),
            match: async (request) => entries.get(keyOf(request))?.clone(),
            put: async (request, response) => entries.set(keyOf(request), response.clone()),
            delete: async (request) => entries.delete(keyOf(request))
        })
    });
}

function installObjectUrls() {
    let n = 0;
    vi.stubGlobal(
        'URL',
        class extends URL {
            static createObjectURL() {
                return `blob:wallpaper-${++n}`;
            }
            static revokeObjectURL() {}
        }
    );
}

function favorite(id) {
    return {
        id,
        kind: 'remote',
        provider: 'unsplash',
        favoritedAt: new Date().toISOString(),
        remote: { rawUrl: url(id), downloadUrl: url(id) },
        downloadState: 'pending'
    };
}

function installLocalIdb() {
    const entries = new Map();
    vi.doMock('../scripts/shared/storage.js', async (importOriginal) => ({
        ...(await importOriginal()),
        openIdb: async () => ({}),
        idbRequest: async (_db, _name, _mode, operation) =>
            operation({
                get: (id) => entries.get(id),
                put: (record) => entries.set(record.id, record),
                delete: (id) => entries.delete(id)
            })
    }));
    return entries;
}

function installAssetIdb(entries) {
    class Transaction {
        objectStore() {
            return {
                get: (id) => {
                    const entry = entries.get(id);
                    const request = { result: entry && { ...entry } };
                    queueMicrotask(() => {
                        request.onsuccess();
                        if (!this.wrote) this.oncomplete?.();
                    });
                    return request;
                },
                put: (record) => this.write(() => entries.set(record.id, record)),
                delete: (id) => this.write(() => entries.delete(id))
            };
        }

        write(commit) {
            this.wrote = true;
            const request = {};
            queueMicrotask(() => {
                request.onsuccess?.();
                this.commit = () => {
                    commit();
                    this.oncomplete();
                };
                if (!this.hold) this.commit();
            });
            return request;
        }
    }

    vi.stubGlobal('IDBTransaction', Transaction);
    return {
        transactions: [],
        holdNext: false,
        transaction() {
            const tx = new Transaction();
            tx.hold = this.holdNext;
            this.holdNext = false;
            this.transactions.push(tx);
            return tx;
        }
    };
}

beforeEach(() => {
    vi.stubGlobal('navigator', {
        ...navigator,
        locks: { request: vi.fn(async (_name, _options, callback) => callback()) }
    });
});

afterEach(() => {
    vi.doUnmock('../scripts/shared/storage.js');
    vi.doUnmock('../scripts/domains/backgrounds/assets-store.js');
    vi.doUnmock('../scripts/domains/backgrounds/image-pipeline.js');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    vi.useRealTimers();
    vi.resetModules();
});

it('retries a stalled provider JSON stream within the wallpaper request budget', async () => {
    vi.useFakeTimers();
    const finish = deferred();
    const photo = { id: 'recovered', urls: { raw: url('recovered') } };
    const signals = [];
    const fetch = vi.fn(async (_url, { signal }) => {
        signals.push(signal);
        if (signals.length > 1) return Response.json(photo);
        return new Response(
            new ReadableStream({
                start(controller) {
                    signal.addEventListener('abort', () => controller.error(signal.reason), {
                        once: true
                    });
                    void finish.promise.then(() => {
                        if (!signal.aborted) {
                            controller.enqueue(new TextEncoder().encode(JSON.stringify(photo)));
                            controller.close();
                        }
                    });
                }
            })
        );
    });
    vi.stubGlobal('fetch', fetch);
    const { unsplashProvider } = await import('../scripts/domains/backgrounds/source-remote.js');
    const result = unsplashProvider.fetchRandom('valid-test-key');
    try {
        await vi.advanceTimersByTimeAsync(16010);
        expect(signals[0]?.aborted).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(2);
        await expect(result).resolves.toMatchObject({ id: 'recovered' });
    } finally {
        finish.resolve();
        await result.catch(() => {});
    }
});

it('does not evict a recently displayed wallpaper when localStorage writes are unavailable', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T11:00:00Z'));
    vi.stubGlobal('requestIdleCallback', undefined);
    installObjectUrls();
    const urls = Array.from({ length: 120 }, (_, i) => url(i));
    const entries = new Map(urls.map((key) => [key, new Response('image')]));
    const now = Date.now();
    localStorage.setItem(
        INDEX,
        JSON.stringify({
            v: 1,
            entries: Object.fromEntries(
                urls.map((key, i) => [
                    key,
                    { size: 5, createdAt: now - 500, lastAccess: now - 500 + i }
                ])
            )
        })
    );
    const indexWrite = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
    });
    installCache(entries);
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('image'))
    );
    const { getCachedObjectUrl, warmCacheUrl } =
        await import('../scripts/domains/backgrounds/image-cache.js');
    try {
        expect(await getCachedObjectUrl(urls[0])).toMatch(/^blob:/);
        expect(await warmCacheUrl(url('new'))).toBe(true);
        await vi.advanceTimersByTimeAsync(3000);
        expect(entries.size).toBe(120);
        expect(entries.has(urls[0])).toBe(true);
        expect(entries.has(urls[1])).toBe(false);
    } finally {
        indexWrite.mockRestore();
    }
});

it('includes pre-upgrade cache entries in the worker budget without a page index', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    vi.stubGlobal('localStorage', undefined);
    const entries = new Map(
        Array.from({ length: 120 }, (_, i) => [url(i), new Response('legacy wallpaper')])
    );
    installCache(entries);
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('new wallpaper'))
    );
    const { warmCacheUrl } = await import('../scripts/domains/backgrounds/image-cache.js');
    expect(await warmCacheUrl(url('new'))).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(entries.size).toBe(120);
    expect(entries.has(url('new'))).toBe(true);
});

it('does not discard a fresh worker download because the page still has its expired index entry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T11:00:00Z'));
    vi.stubGlobal('requestIdleCallback', undefined);
    const key = url('replaced');
    const now = Date.now();
    const oldTime = now - 15 * 86400000;
    const entries = new Map([
        [
            key,
            new Response('fresh', {
                headers: { 'X-Aura-Cache-Created-At': String(now), 'X-Aura-Cache-Size': '5' }
            })
        ]
    ]);
    localStorage.setItem(
        INDEX,
        JSON.stringify({
            v: 1,
            entries: { [key]: { size: 3, createdAt: oldTime, lastAccess: oldTime } }
        })
    );
    installCache(entries);
    const { warmCacheUrl } = await import('../scripts/domains/backgrounds/image-cache.js');
    expect(await warmCacheUrl(key)).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(entries.has(key)).toBe(true);
    expect(JSON.parse(localStorage.getItem(INDEX)).entries[key]).toMatchObject({
        createdAt: now,
        size: 5
    });
});

it('does not recreate a favorite thumbnail deleted while its legacy image is being resized', async () => {
    const entries = new Map([['removed', { id: 'removed', fullBlob: new Blob(['full']) }]]);
    const db = installAssetIdb(entries);
    const { assetsStore } = await import('../scripts/domains/backgrounds/assets-store.js');
    assetsStore._db = db;
    const resize = deferred();
    const compress = vi.spyOn(assetsStore, '_compressBlob').mockReturnValueOnce(resize.promise);
    const migration = assetsStore.upgradeThumbnailFromCache('removed');
    try {
        await vi.waitFor(() => expect(compress).toHaveBeenCalledOnce());
        await expect(assetsStore.delete('removed')).resolves.toBe(true);
    } finally {
        resize.resolve(new Blob(['resized']));
    }
    await expect(migration).resolves.toBeNull();
    expect(entries.has('removed')).toBe(false);
});

it('reports an atomic favorite thumbnail save only after the IDB transaction commits', async () => {
    const entries = new Map();
    const db = installAssetIdb(entries);
    db.holdNext = true;
    const { assetsStore } = await import('../scripts/domains/backgrounds/assets-store.js');
    assetsStore._db = db;
    const finished = vi.fn();
    const write = assetsStore.saveThumbnail('commit', new Blob(['thumb'])).then(finished);
    await vi.waitFor(() => expect(db.transactions[0]?.commit).toBeTypeOf('function'));
    expect(finished).not.toHaveBeenCalled();
    expect(entries.has('commit')).toBe(false);
    db.transactions[0].commit();
    await write;
    expect(finished).toHaveBeenCalledWith(true);
    expect(entries.has('commit')).toBe(true);
});

it('finds the remaining local wallpaper when the first file metadata points to a missing blob', async () => {
    const entries = installLocalIdb();
    installObjectUrls();
    const fullBlob = new Blob(['full']);
    const smallBlob = new Blob(['small']);
    entries.set('available', { fullBlob, smallBlob, size: fullBlob.size + smallBlob.size });
    setStorageData(
        {
            backgroundFiles: {
                missing: { id: 'missing', size: 1 },
                available: { id: 'available', size: fullBlob.size + smallBlob.size }
            }
        },
        'local'
    );
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { localFilesManager } = await import('../scripts/domains/backgrounds/source-local.js');
    await localFilesManager.init();
    await expect(localFilesManager.getRandomFile()).resolves.toMatchObject({ id: 'available' });
});

it('does not revive metadata for another file deleted by a different tab', async () => {
    const entries = installLocalIdb();
    const fullBlob = new Blob(['full']);
    const smallBlob = new Blob(['small']);
    const old = {
        first: { id: 'first', size: fullBlob.size + smallBlob.size },
        second: { id: 'second', size: 1 }
    };
    entries.set('first', { fullBlob, smallBlob, size: old.first.size });
    setStorageData({ backgroundFiles: old }, 'local');
    const { localFilesManager } = await import('../scripts/domains/backgrounds/source-local.js');
    await localFilesManager.init();

    // The other tab's storage update is committed, but its change event has not arrived.
    setStorageData({ backgroundFiles: { first: old.first } }, 'local');
    await localFilesManager.deleteFile('first', { silent: true });
    expect(entries.has('first')).toBe(false);
    expect(getStorageData('local').backgroundFiles).toEqual({});
});

it('keeps the locally committed selection after an older cross-tab selection arrives', async () => {
    const entries = installLocalIdb();
    installObjectUrls();
    const fullBlob = new Blob(['full']);
    const smallBlob = new Blob(['small']);
    for (const id of ['first', 'second']) {
        entries.set(id, { fullBlob, smallBlob });
    }
    const before = {
        first: { id: 'first', size: 1, selected: false },
        second: { id: 'second', size: 1, selected: false }
    };
    const previousTabSelection = {
        first: { ...before.first },
        second: { ...before.second, selected: true }
    };
    setStorageData({ backgroundFiles: before }, 'local');
    const { localFilesManager } = await import('../scripts/domains/backgrounds/source-local.js');
    await localFilesManager.init();

    const get = chrome.storage.local.get.getMockImplementation();
    chrome.storage.local.get.mockImplementationOnce((keys) => {
        setStorageData({ backgroundFiles: previousTabSelection }, 'local');
        triggerStorageChange({ backgroundFiles: { newValue: previousTabSelection } }, 'local');
        return get(keys);
    });
    await localFilesManager.selectFile('first');
    expect(getStorageData('local').backgroundFiles.first.selected).toBe(true);
    await expect(localFilesManager.getSelectedFile()).resolves.toMatchObject({ id: 'first' });
});

it('does not publish upload success or retain previews when the upload rolls back', async () => {
    const entries = installLocalIdb();
    installObjectUrls();
    const create = vi.spyOn(URL, 'createObjectURL');
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const showNotification = vi.fn();
    vi.doMock('../scripts/domains/backgrounds/image-pipeline.js', async (importOriginal) => ({
        ...(await importOriginal()),
        compressImage: async () => new Blob(['thumbnail'], { type: 'image/jpeg' }),
        showNotification
    }));
    chrome.storage.local.set.mockRejectedValueOnce(new Error('temporary local write failure'));
    const { localFilesManager } = await import('../scripts/domains/backgrounds/source-local.js');
    const file = new File(['original'], 'wallpaper.jpg', { type: 'image/jpeg' });
    await expect(localFilesManager.addFiles([file])).rejects.toThrow(
        'temporary local write failure'
    );
    expect(entries.size).toBe(0);
    expect(showNotification.mock.calls.some(([, kind]) => kind === 'success')).toBe(false);
    expect(create).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledWith(create.mock.results[0].value);
});

it('retries a claimed favorite following a transient metadata commit failure', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    const assets = {
        init: vi.fn(),
        hasThumbnail: async () => true,
        hasFullImage: async () => true
    };
    vi.doMock('../scripts/domains/backgrounds/assets-store.js', () => ({ assetsStore: assets }));
    setStorageData({ [QUEUE]: { sample: { attempts: 0, nextAt: 0 } } }, 'local');
    const { libraryStore } = await import('../scripts/domains/backgrounds/library-store.js');
    await libraryStore.upsert(favorite('sample'));
    chrome.storage.local.set.mockImplementationOnce(async (data) => {
        Object.assign(chrome.storage.local._data, data);
    });
    chrome.storage.local.set.mockRejectedValueOnce(new Error('temporary local write failure'));
    await libraryStore.processQueue().catch(() => {});
    expect(getStorageData('local')[QUEUE].sample.token).toBeTruthy();

    await vi.advanceTimersByTimeAsync(120100);
    expect(libraryStore.get('sample').downloadState).toBe('ready');
    expect(getStorageData('local')[QUEUE]).toEqual({});
});

it('queues subsequent restored favorites even beyond the old first-200 startup batch', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', vi.fn());
    const items = Object.fromEntries(
        Array.from({ length: 201 }, (_, i) => [`restored-${i}`, favorite(`restored-${i}`)])
    );
    const { IS_SAFARI } = await import('../scripts/platform/target.js');
    if (IS_SAFARI) {
        // A large set is already synced. This case does not attempt to upload it.
        const { buildFavoritesRemoteShardDocs } =
            await import('../scripts/platform/storage-model.js');
        setStorageData(buildFavoritesRemoteShardDocs(items), 'sync');
    } else {
        setStorageData({ libraryItems: items }, 'local');
    }
    const { libraryStore } = await import('../scripts/domains/backgrounds/library-store.js');
    await libraryStore.init();
    await vi.waitFor(() =>
        expect(Object.keys(getStorageData('local')[QUEUE] || {})).toHaveLength(201)
    );
});

it('recovers a newly favorited item when the first queue write fails', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', vi.fn());
    const item = favorite('sample');
    const write = chrome.storage.local.set.getMockImplementation();
    chrome.storage.local.set.mockImplementationOnce(write);
    chrome.storage.local.set.mockRejectedValueOnce(new Error('temporary queue write failure'));
    const { libraryStore } = await import('../scripts/domains/backgrounds/library-store.js');
    await expect(
        libraryStore.addRemoteFavoriteFromBackground({
            id: item.id,
            urls: { full: item.remote.downloadUrl }
        })
    ).resolves.toBe(true);
    expect(libraryStore.has(item.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(60100);
    expect(getStorageData('local')[QUEUE]?.[item.id]).toMatchObject({ attempts: 0 });
});

it('serializes concurrent favorite edits when Web Locks cannot be acquired', async () => {
    vi.spyOn(navigator.locks, 'request').mockRejectedValue(new Error('locks unavailable'));
    const { libraryStore } = await import('../scripts/domains/backgrounds/library-store.js');
    await libraryStore.init({ scheduleDownloads: false });
    await Promise.all([
        libraryStore.upsert(favorite('left')),
        libraryStore.upsert(favorite('right'))
    ]);
    expect(
        libraryStore
            .getAll()
            .map(({ id }) => id)
            .sort()
    ).toEqual(['left', 'right']);
    const { browserServices } = await import('../scripts/platform/browser-services.js');
    const { libraryItems } = await browserServices.storage.local.get('libraryItems');
    expect(Object.keys(libraryItems).sort()).toEqual(['left', 'right']);
});

it('does not use a small-screen prewarm entry as the wallpaper for a larger screen', async () => {
    vi.stubGlobal('caches', undefined);
    vi.stubGlobal('devicePixelRatio', 1);
    const { unsplashProvider } = await import('../scripts/domains/backgrounds/source-remote.js');
    vi.spyOn(unsplashProvider, 'fetchBatch').mockImplementation(
        async (_key, _count, _query, opts) => [
            {
                id: `photo-${opts.targetWidth}`,
                urls: { full: `${url(opts.targetWidth)}?w=${opts.targetWidth}` }
            }
        ]
    );
    const { refillPrewarmPool, popPrewarmedBackground } =
        await import('../scripts/domains/backgrounds/prewarm-pool.js');
    const input = { source: 'unsplash', apiKey: 'test-key' };
    expect(await refillPrewarmPool({ ...input, targetWidth: 1920 })).toBe(1);
    vi.stubGlobal('screen', { width: 3400 });
    expect(await popPrewarmedBackground('unsplash')).toBeNull();
    expect(await refillPrewarmPool({ ...input, targetWidth: 3840 })).toBe(1);
    await expect(popPrewarmedBackground('unsplash')).resolves.toMatchObject({ id: 'photo-3840' });
});

it('rearms a due refresh promptly after a transient worker delivery error', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T11:00:00Z'));
    const { IS_SAFARI } = await import('../scripts/platform/target.js');
    setStorageData({ backgroundSettings: { type: 'unsplash', frequency: 'hour' } });
    setStorageData({ lastBackgroundChange: '2026-12-06T09:00:00Z' }, 'local');
    const failing = IS_SAFARI ? chrome.storage.local.set : chrome.runtime.sendMessage;
    failing.mockRejectedValueOnce(new Error('temporary delivery failure'));
    await import('../background-worker.js');
    const listener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    await listener({ name: 'refreshBackground' });
    expect(failing).toHaveBeenCalledOnce();
    expect(chrome.alarms.create).toHaveBeenCalledWith('refreshBackground', {
        delayInMinutes: 1,
        periodInMinutes: 60
    });
});

it('ignores a queued refill message for a provider that is no longer selected', async () => {
    vi.stubGlobal('caches', undefined);
    setStorageData({
        backgroundSettings: {
            type: 'pexels',
            frequency: 'tabs',
            apiKeys: { pexels: 'current-test-key', unsplash: 'stale-test-key' }
        }
    });
    const { pexelsProvider, unsplashProvider } =
        await import('../scripts/domains/backgrounds/source-remote.js');
    const stale = vi.spyOn(unsplashProvider, 'fetchBatch').mockResolvedValue([]);
    const current = vi.spyOn(pexelsProvider, 'fetchBatch').mockResolvedValue([]);
    const { REFILL_PREWARM_POOL_MESSAGE } =
        await import('../scripts/domains/backgrounds/prewarm-pool.js');
    await import('../background-worker.js');
    const listener = chrome.runtime.onMessage.addListener.mock.calls[0][0];
    listener({ type: REFILL_PREWARM_POOL_MESSAGE, source: 'unsplash', targetWidth: 1920 });
    listener({ type: REFILL_PREWARM_POOL_MESSAGE, source: 'pexels', targetWidth: 1920 });
    await vi.waitFor(() => expect(current).toHaveBeenCalledOnce());
    expect(stale).not.toHaveBeenCalled();
});
