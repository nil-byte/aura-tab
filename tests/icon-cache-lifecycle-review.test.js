import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IconCacheManager } from '../scripts/platform/icon-cache.js';

const { records } = vi.hoisted(() => ({ records: new Map() }));
vi.mock('../scripts/shared/storage.js', () => {
    const store = {
        get: (key) => records.get(key),
        put: (record) => records.set(record.cacheKey, { ...record }),
        delete: (key) => records.delete(key),
        clear: () => records.clear()
    };
    return {
        openIdb: async () => ({
            objectStoreNames: { contains: () => true },
            transaction: () => {
                const tx = {
                    objectStore: () => ({
                        get: (key) => {
                            const request = { result: store.get(key) };
                            queueMicrotask(() => {
                                request.onsuccess?.();
                                tx.oncomplete?.();
                            });
                            return request;
                        },
                        put: store.put
                    })
                };
                return tx;
            },
            close: () => {}
        }),
        idbRequest: async (_db, _name, _mode, action) => action(store),
        idbBatch: async (_db, _name, action) => action(store),
        idbCursorAll: async () =>
            [...records.values()].sort((a, b) => a.lastAccessedAt - b.lastAccessedAt),
        idbCursorEach: async (_db, _name, action) => [...records.values()].forEach(action)
    };
});

const config = { ...IconCacheManager.CONFIG };
let cache;
const icon = () => new Blob(['x'.repeat(64)], { type: 'image/png' });
beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('BroadcastChannel', TabChannel);
    records.clear();
    cache = new IconCacheManager();
});
afterEach(() => {
    cache.destroy();
    vi.unstubAllGlobals();
    Object.assign(IconCacheManager.CONFIG, config);
    vi.useRealTimers();
});

it('persists a regularly used in-memory entry once its persisted access is a day old', async () => {
    const time = new Date('2026-12-01T00:00:00Z').getTime();
    const hour = 3600000;
    vi.setSystemTime(time);
    await cache.set('active', icon(), '');
    for (const elapsed of [12, 23, 25]) {
        vi.setSystemTime(time + elapsed * hour);
        expect(await cache.get('active')).not.toBeNull();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(records.get('active').lastAccessedAt).toBe(time + 25 * hour);
});

it('continues evicting batches until the cache is within budget without another write', async () => {
    Object.assign(IconCacheManager.CONFIG, { MAX_ENTRIES: 2, EVICTION_BATCH: 1 });
    for (let i = 0; i < 5; i++) await cache.set(String(i), icon(), '');
    await vi.runAllTimersAsync();
    expect(records.size).toBe(2);
});

// Two tab-local endpoints over one extension-origin channel, with queued delivery like the browser.
class TabChannel {
    static endpoints = new Set();
    constructor(name) {
        this.name = name;
        TabChannel.endpoints.add(this);
    }
    postMessage(data) {
        for (const peer of TabChannel.endpoints) {
            if (peer !== this && peer.name === this.name) {
                setTimeout(() => {
                    if (TabChannel.endpoints.has(peer))
                        peer.onmessage?.({ data: structuredClone(data) });
                }, 0);
            }
        }
    }
    close() {
        TabChannel.endpoints.delete(this);
    }
}

it('invalidates the other tab on committed refresh, deletion, and clear', async () => {
    vi.stubGlobal('BroadcastChannel', TabChannel);
    const otherTab = new IconCacheManager();
    try {
        await cache.set('site', icon(), 'old');
        await cache.set('unrelated', icon(), 'unchanged');
        const displayed = await otherTab.get('site');
        const unrelated = await otherTab.get('unrelated');
        expect(displayed.sourceUrl).toBe('old');
        await vi.advanceTimersByTimeAsync(0);

        await cache.set('site', icon(), 'fresh');
        await vi.advanceTimersByTimeAsync(0);
        expect((await otherTab.get('site')).sourceUrl).toBe('fresh');
        expect(displayed.sourceUrl).toBe('old');
        expect(await otherTab.get('unrelated')).toBe(unrelated);

        await otherTab.delete('site');
        await vi.advanceTimersByTimeAsync(0);
        expect(await cache.get('site')).toBeNull();

        await otherTab.clear();
        await vi.advanceTimersByTimeAsync(0);
        expect(await cache.get('unrelated')).toBeNull();
    } finally {
        otherTab.destroy();
        cache.destroy();
        vi.unstubAllGlobals();
    }
    expect(TabChannel.endpoints.size).toBe(0);
});

it('reads IndexedDB rather than a stale LRU when the channel is unavailable', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const otherTab = new IconCacheManager();
    try {
        await cache.set('site', icon(), 'old');
        expect((await otherTab.get('site')).sourceUrl).toBe('old');
        await cache.set('site', icon(), 'fresh');
        expect((await otherTab.get('site')).sourceUrl).toBe('fresh');
        await cache.delete('site');
        expect(await otherTab.get('site')).toBeNull();
    } finally {
        otherTab.destroy();
        vi.unstubAllGlobals();
    }
});
