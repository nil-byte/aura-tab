import { afterEach, expect, it, vi } from 'vitest';
import { setStorageData } from './setup.js';

const POOL = 'aura:bgPrewarmPool:v1';
const QUEUE = 'libraryDownloadQueueV1';
const url = (id) => `https://example.test/${id}.jpg`;
const wallpaper = (id) => ({ id, urls: { full: url(id) } });
const remoteFavorite = {
    id: 'photo',
    kind: 'remote',
    provider: 'unsplash',
    favoritedAt: '2026-06-01T00:00:00.000Z',
    remote: { downloadUrl: url('photo') },
    downloadState: 'pending'
};
const load = (name) => import(`../scripts/domains/backgrounds/${name}.js`);

function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function cacheMock(entries = new Map()) {
    return {
        keys: async () => [...entries.keys()].map((key) => new Request(key)),
        match: async (key) => entries.get(typeof key === 'string' ? key : key.url)?.clone(),
        put: async (key, response) => {
            entries.set(key, response.clone());
        },
        delete: async (key) => entries.delete(typeof key === 'string' ? key : key.url)
    };
}

afterEach(() => {
    vi.doUnmock('../scripts/shared/storage.js');
    vi.doUnmock('../scripts/domains/backgrounds/assets-store.js');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetModules();
});

it('1: IDB eviction does not restore an item deleted after scanning or overwrite newer fields', async () => {
    const thumb = new Blob(['new thumbnail']);
    const entry = (id) => ({
        id,
        fullBlob: new Blob(['full']),
        fullSize: 600 * 1024 * 1024,
        lastAccessedAt: 1
    });
    const candidates = [entry('deleted'), entry('edited'), entry('untouched')];
    const records = new Map([
        ['edited', { ...candidates[1], thumbnailBlob: thumb }],
        ['untouched', { ...candidates[2] }]
    ]);
    const store = {
        get(id) {
            const request = { result: records.get(id) };
            queueMicrotask(() => request.onsuccess());
            return request;
        },
        put: vi.fn((record) => records.set(record.id, record))
    };
    vi.doMock('../scripts/shared/storage.js', async (importOriginal) => ({
        ...(await importOriginal()),
        idbCursorAll: async () => candidates,
        idbBatch: async (_db, _name, batch) => {
            batch(store);
            await Promise.resolve();
        }
    }));
    const { assetsStore } = await load('assets-store');
    assetsStore._db = {};
    await assetsStore._evictIfNeeded();
    expect(records.has('deleted')).toBe(false);
    expect(records.get('edited').thumbnailBlob).toBe(thumb);
    expect(records.get('edited').fullBlob).toBeUndefined();
});

it('2: an empty pool requests a refill while falling back to a live provider request', async () => {
    const { backgroundSystem } = await load('controller');
    const { unsplashProvider } = await load('source-remote');
    const { browserServices } = await import('../scripts/platform/browser-services.js');
    const send = vi.mocked(browserServices.api.runtime.sendMessage).mockResolvedValue(undefined);
    vi.spyOn(unsplashProvider, 'fetchRandom').mockResolvedValue(wallpaper('live'));
    backgroundSystem.settings = {
        ...backgroundSystem.settings,
        type: 'unsplash',
        frequency: 'tabs',
        apiKeys: { unsplash: 'test-key' }
    };
    await expect(backgroundSystem.getProviderBackground('unsplash')).resolves.toEqual(
        wallpaper('live')
    );
    await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'refillPrewarmPool',
                source: 'unsplash'
            })
        )
    );
});

it('3: opening a second tab does not reset a live download claim or failure backoff', async () => {
    vi.useFakeTimers();
    const download = deferred();
    const blob = new Blob(['full']);
    const assets = {
        init: vi.fn(),
        hasThumbnail: vi.fn(async () => false),
        hasFullImage: vi.fn(async () => false),
        downloadFullImage: vi.fn(() => download.promise),
        compressBlobToThumbnail: vi.fn(async () => blob),
        saveThumbnail: vi.fn(async () => true),
        saveFullImage: vi.fn(async () => true)
    };
    vi.doMock('../scripts/domains/backgrounds/assets-store.js', () => ({ assetsStore: assets }));
    setStorageData({ [QUEUE]: { photo: { nextAt: 0, attempts: 0 } } }, 'local');
    const { browserServices } = await import('../scripts/platform/browser-services.js');
    const { libraryStore: first } = await load('library-store');
    const second = new first.constructor();
    await first.upsert(remoteFavorite);
    const firstWork = first.processQueue();
    try {
        await vi.waitFor(() => expect(assets.downloadFullImage).toHaveBeenCalledOnce());
        const lease = (await browserServices.storage.local.get(QUEUE))[QUEUE].photo;
        await second.enqueueDownloads(['photo']);
        expect((await browserServices.storage.local.get(QUEUE))[QUEUE].photo).toEqual(lease);
        await second.processQueue();
        expect(assets.downloadFullImage).toHaveBeenCalledOnce();
    } finally {
        download.resolve(blob);
        await firstWork;
    }
    expect(first.get('photo').downloadState).toBe('ready');
    expect(assets.saveFullImage).toHaveBeenCalledOnce();

    const retry = { nextAt: Date.now() + 60000, attempts: 2 };
    await browserServices.storage.local.set({ [QUEUE]: { photo: retry } });
    await second.enqueueDownloads(['photo']);
    expect((await browserServices.storage.local.get(QUEUE))[QUEUE].photo).toEqual(retry);
});

it('3: an expired claimant cannot overwrite a newer successful claim', async () => {
    vi.useFakeTimers();
    const oldDownload = deferred();
    const blob = new Blob(['full']);
    const assets = {
        init: vi.fn(),
        hasThumbnail: vi.fn(async () => false),
        hasFullImage: vi.fn(async () => false),
        downloadFullImage: vi
            .fn()
            .mockImplementationOnce(() => oldDownload.promise)
            .mockResolvedValueOnce(blob),
        compressBlobToThumbnail: vi.fn(async () => blob),
        saveThumbnail: vi.fn(async () => true),
        saveFullImage: vi.fn(async () => true)
    };
    vi.doMock('../scripts/domains/backgrounds/assets-store.js', () => ({ assetsStore: assets }));
    setStorageData({ [QUEUE]: { photo: { nextAt: 0, attempts: 0 } } }, 'local');
    const { browserServices } = await import('../scripts/platform/browser-services.js');
    const { libraryStore: first } = await load('library-store');
    const second = new first.constructor();
    await first.upsert(remoteFavorite);
    const firstWork = first.processQueue();
    try {
        await vi.waitFor(() => expect(assets.downloadFullImage).toHaveBeenCalledOnce());
        vi.setSystemTime(Date.now() + 120001);
        await second.processQueue();
        expect(second.get('photo').downloadState).toBe('ready');
    } finally {
        oldDownload.resolve(null);
        await firstWork;
    }
    expect((await browserServices.storage.local.get(QUEUE))[QUEUE]).toEqual({});
    const stored = await browserServices.storage.local.get('libraryItems');
    expect(stored.libraryItems.photo.downloadState).toBe('ready');
});

it('4: concurrent tabs consume two different prewarmed entries', async () => {
    setStorageData(
        {
            [POOL]: {
                unsplash: ['one', 'two'].map((id) => ({ ...wallpaper(id), cachedAt: Date.now() }))
            }
        },
        'local'
    );
    let tail = Promise.resolve();
    vi.spyOn(navigator.locks, 'request').mockImplementation((_name, _options, callback) => {
        const task = tail.then(callback);
        tail = task.catch(() => {});
        return task;
    });
    const first = await load('prewarm-pool');
    vi.resetModules();
    const second = await load('prewarm-pool');
    const results = await Promise.all([
        first.popPrewarmedBackground('unsplash'),
        second.popPrewarmedBackground('unsplash')
    ]);
    expect(results.map(({ id }) => id)).toEqual(['one', 'two']);
});

it('6: stored local wallpaper hydration preserves the small image for a full-decode failure', async () => {
    const { localFilesManager } = await load('source-local');
    const { BACKGROUND_SYNC_METHODS } = await load('controller-sync');
    const { backgroundApplyMethods } = await load('background-apply');
    const full = 'blob:full';
    const small = 'blob:small';
    vi.spyOn(localFilesManager, 'getFile').mockImplementation(async (_id, _scope, options) => ({
        id: 'local',
        color: '#112233',
        file: {},
        urls: options.includeSmall ? { full, small } : { full }
    }));
    vi.stubGlobal(
        'Image',
        class {
            set src(value) {
                queueMicrotask(() => (value === full ? this.onerror?.() : this.onload?.()));
            }
        }
    );
    const background = await BACKGROUND_SYNC_METHODS._hydrateStoredBackground({
        id: 'local',
        file: {}
    });
    const mediaContainer = document.createElement('div');
    await backgroundApplyMethods._applyBackgroundInternal.call(
        {
            ...backgroundApplyMethods,
            wrapper: document.createElement('div'),
            mediaContainer,
            settings: { type: 'files', fadein: 0 },
            _emitBackgroundApplied() {}
        },
        background,
        { phase: 'startup' }
    );
    expect(mediaContainer.lastElementChild?.style.backgroundImage).toContain(small);
});

it('7: the wallpaper cache aborts a stalled response body within the download budget', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('caches', { open: async () => cacheMock() });
    let signal;
    const stop = deferred();
    vi.stubGlobal(
        'fetch',
        vi.fn(async (_url, options) => {
            signal = options.signal;
            return new Response(
                new ReadableStream({
                    start(controller) {
                        signal.addEventListener('abort', () =>
                            controller.error(new Error('aborted'))
                        );
                        void stop.promise.then(() => {
                            try {
                                controller.error(new Error('test cleanup'));
                            } catch {}
                        });
                    }
                })
            );
        })
    );
    const { warmCacheUrl } = await load('image-cache');
    const warming = warmCacheUrl(url('stalled'));
    try {
        await vi.advanceTimersByTimeAsync(15001);
        expect(signal?.aborted).toBe(true);
        await expect(warming).resolves.toBe(false);
    } finally {
        stop.resolve();
        await warming;
    }
});

it('8: a fresh worker counts cached bytes left by a previous worker when enforcing limits', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', undefined);
    const entries = new Map();
    vi.stubGlobal('caches', { open: async () => cacheMock(entries) });
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('image'))
    );
    const previous = await load('image-cache');
    expect(await previous.warmCacheUrl(url('old'))).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(entries.has(url('old'))).toBe(true);
    const { CACHE_CONFIG } = await load('types');
    await vi.advanceTimersByTimeAsync(CACHE_CONFIG.ttlMs + 1);
    vi.resetModules();
    const fresh = await load('image-cache');
    expect(await fresh.warmCacheUrl(url('new'))).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(entries.has(url('old'))).toBe(false);
    expect(entries.has(url('new'))).toBe(true);
});

it('9: consuming a predecoded local wallpaper releases the unused small URL, not the mounted full URL', async () => {
    const { backgroundApplyMethods: methods } = await load('background-apply');
    const { blobUrlManager } = await load('blob-url-manager');
    const full = 'blob:predecoded-full';
    const small = 'blob:unused-small';
    vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce(full).mockReturnValueOnce(small);
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const mediaContainer = document.createElement('div');
    const background = {
        id: 'local',
        file: {},
        urls: {
            full: blobUrlManager.create(new Blob(['full']), 'preload-local-test'),
            small: blobUrlManager.create(new Blob(['small']), 'preload-local-test')
        }
    };
    const ctx = {
        ...methods,
        mediaContainer,
        wrapper: document.createElement('div'),
        settings: { type: 'files', fadein: 0 },
        _loadMutex: { acquire: async () => {}, release() {}, isLocked: false },
        nextBackground: {
            background,
            type: 'files',
            predecodedUrl: full,
            predecodedImg: { complete: true, naturalWidth: 100 }
        },
        _prepareBackgroundForDisplay: async (bg) => bg,
        _saveBackgroundState: async () => {},
        _emitBackgroundApplied() {},
        preloadNextBackground() {}
    };
    try {
        await ctx.refresh();
        expect(mediaContainer.lastElementChild.style.backgroundImage).toContain(full);
        expect(revoke).toHaveBeenCalledWith(small);
        expect(revoke).not.toHaveBeenCalledWith(full);
    } finally {
        blobUrlManager.releaseAll();
    }
});
