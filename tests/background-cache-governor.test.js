import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

async function loadPipelineModule() {
    vi.resetModules();
    return import('../scripts/domains/backgrounds/image-pipeline.js');
}

describe('background cache governor', () => {
    let originalFetch;
    let originalCaches;
    let originalCreateObjectURL;
    let originalRevokeObjectURL;
    let originalRequestIdleCallback;

    let cacheStore;
    let cacheMock;

    beforeEach(() => {
        localStorage.clear();

        originalFetch = global.fetch;
        originalCaches = global.caches;
        originalCreateObjectURL = URL.createObjectURL;
        originalRevokeObjectURL = URL.revokeObjectURL;
        originalRequestIdleCallback = global.requestIdleCallback;

        cacheStore = new Map();
        cacheMock = {
            match: vi.fn(async (url) => cacheStore.get(url)),
            put: vi.fn(async (url, response) => {
                cacheStore.set(url, response);
            }),
            delete: vi.fn(async (url) => cacheStore.delete(url))
        };

        global.caches = {
            open: vi.fn(async () => cacheMock)
        };
        global.fetch = vi.fn(async (url) => new Response(`img:${url}`, {
            status: 200,
            headers: { 'Content-Type': 'image/jpeg' }
        }));

        URL.createObjectURL = vi.fn(() => `blob:mock-${Math.random().toString(16).slice(2)}`);
        URL.revokeObjectURL = vi.fn();
        delete global.requestIdleCallback;
    });

    afterEach(() => {
        global.fetch = originalFetch;
        global.caches = originalCaches;
        URL.createObjectURL = originalCreateObjectURL;
        URL.revokeObjectURL = originalRevokeObjectURL;
        global.requestIdleCallback = originalRequestIdleCallback;
        vi.clearAllMocks();
        vi.useRealTimers();
    });

    it('paints both the downloaded and offline cached wallpaper when the index lock rejects', async () => {
        const { backgroundApplyMethods, blobUrlManager } = await loadPipelineModule();
        const lock = vi.spyOn(navigator.locks, 'request').mockRejectedValue(new Error('lock denied'));
        const url = 'https://example.com/offline.jpg';
        vi.stubGlobal('Image', class {
            set src(value) {
                queueMicrotask(() => value.startsWith('blob:') ? this.onload?.() : this.onerror?.());
            }
        });
        const media = document.createElement('div');
        document.body.append(media);
        const ctx = {
            ...backgroundApplyMethods, mediaContainer: media, wrapper: document.createElement('div'),
            settings: { type: 'bing', fadein: 0 }, _emitBackgroundApplied() {}
        };
        try {
            const wallpaper = { id: 'offline', color: '#112233', urls: { full: url } };
            await ctx._applyBackgroundInternal(wallpaper);
            const downloaded = media.lastElementChild;
            expect(downloaded.classList.contains('ready')).toBe(true);
            expect(cacheStore.has(url)).toBe(true);
            global.fetch.mockRejectedValue(new Error('offline'));
            await ctx._applyBackgroundInternal(wallpaper);
            expect(media.lastElementChild).not.toBe(downloaded);
            expect(media.lastElementChild.classList.contains('ready')).toBe(true);
            expect(global.fetch).toHaveBeenCalledTimes(1);
            expect(lock).toHaveBeenCalled();
        } finally {
            lock.mockRestore();
            blobUrlManager.releaseAll();
            media.remove();
            vi.unstubAllGlobals();
        }
    });

    it('can warm the cache after a temporary CacheStorage.open rejection', async () => {
        const { warmCacheUrl } = await loadPipelineModule();
        global.caches.open.mockRejectedValueOnce(new Error('temporarily unavailable'));
        const url = 'https://example.com/retry.jpg';
        expect(await warmCacheUrl(url)).toBe(false);
        expect(await warmCacheUrl(url)).toBe(true);
        expect(cacheStore.has(url)).toBe(true);
    });

    it('shares an in-flight warmup with foreground loads and gives each layer its own URL', async () => {
        const { warmCacheUrl, fetchAndCacheObjectUrl, blobUrlManager } = await loadPipelineModule();
        const url = 'https://example.com/shared.jpg';
        let finish;
        const network = new Promise(resolve => { finish = resolve; });
        global.fetch.mockImplementation(() => network.then(() => new Response('image')));
        try {
            const warming = warmCacheUrl(url);
            await vi.waitFor(() => expect(global.fetch).toHaveBeenCalledOnce());
            const first = fetchAndCacheObjectUrl(url, 'first');
            const second = fetchAndCacheObjectUrl(url, 'second');
            finish();
            const [cached, firstUrl, secondUrl] = await Promise.all([warming, first, second]);
            expect(cached).toBe(true);
            expect(global.fetch).toHaveBeenCalledTimes(1);
            expect(firstUrl).not.toBe(secondUrl);
            expect(cacheMock.put).toHaveBeenCalledTimes(1);
        } finally {
            blobUrlManager.releaseAll();
        }
    });

    it('keeps another tab’s warm cache entries when updating the shared index', async () => {
        const firstTab = await loadPipelineModule();
        const secondTab = await loadPipelineModule();
        const urls = ['a', 'b', 'c'].map(id => `https://example.com/${id}.jpg`);
        await firstTab.warmCacheUrl(urls[0]);
        await secondTab.warmCacheUrl(urls[1]);
        await firstTab.warmCacheUrl(urls[2]);
        const stored = JSON.parse(localStorage.getItem('aura:bgCacheIndex:v1'));
        expect(Object.keys(stored.entries).sort()).toEqual(urls);
    });

    it('records cache index metadata on fetch and cache hit', async () => {
        const { fetchAndCacheObjectUrl, getCachedObjectUrl } = await loadPipelineModule();
        const targetUrl = 'https://example.com/background-1.jpg';

        await fetchAndCacheObjectUrl(targetUrl, 'cache-test');
        const rawAfterFetch = localStorage.getItem('aura:bgCacheIndex:v1');
        expect(rawAfterFetch).toBeTruthy();
        const indexAfterFetch = JSON.parse(rawAfterFetch);
        expect(indexAfterFetch.entries[targetUrl]).toBeTruthy();

        const firstAccess = indexAfterFetch.entries[targetUrl].lastAccess;
        await getCachedObjectUrl(targetUrl, 'cache-test-hit');
        const indexAfterHit = JSON.parse(localStorage.getItem('aura:bgCacheIndex:v1'));
        expect(indexAfterHit.entries[targetUrl].lastAccess).toBeGreaterThanOrEqual(firstAccess);
    });

    it('enforces maxEntries limit during scheduled cleanup', async () => {
        vi.useFakeTimers();
        const { fetchAndCacheObjectUrl } = await loadPipelineModule();

        for (let i = 0; i < 126; i++) {
            await fetchAndCacheObjectUrl(`https://example.com/background-${i}.jpg`, 'cache-bulk');
        }

        await vi.advanceTimersByTimeAsync(3000);

        const index = JSON.parse(localStorage.getItem('aura:bgCacheIndex:v1'));
        expect(Object.keys(index.entries).length).toBeLessThanOrEqual(120);
        expect(cacheMock.delete).toHaveBeenCalled();
    });
});
