import { CACHE_CONFIG } from './types.js';
import { t } from '../../platform/i18n.js';
import { blobUrlManager } from './blob-url-manager.js';

const CACHE_INDEX_STORAGE_KEY = 'aura:bgCacheIndex:v1';
const CACHE_INDEX_VERSION = 1;
const CACHE_CREATED_AT_HEADER = 'X-Aura-Cache-Created-At';
const CACHE_SIZE_HEADER = 'X-Aura-Cache-Size';
const CACHE_INITIAL_ACCESS_HEADER = 'X-Aura-Cache-Initial-Access';

let _cachePromise = null;
let _cacheCleanupScheduled = false;
let _cacheCleanupTask = null;
let _cacheStartupCleanupPlanned = false;
const pendingDownloads = new Map();
let memoryIndex = createEmptyCacheIndex();
let memoryIndexDirty = false;

async function withIndexLock(task) {
    const locks = globalThis.navigator?.locks;
    if (!locks?.request) return task();
    let acquired = false;
    try {
        return await locks.request(CACHE_INDEX_STORAGE_KEY, { mode: 'exclusive' }, () => {
            acquired = true;
            return task();
        });
    } catch (error) {
        if (acquired) throw error;
        // Some contexts expose Web Locks but reject acquisition. Use the lockless path there.
        return task();
    }
}

function getCacheLimits() {
    const maxEntries =
        Number.isFinite(CACHE_CONFIG.maxEntries) && CACHE_CONFIG.maxEntries > 0
            ? CACHE_CONFIG.maxEntries
            : 120;
    const maxBytes =
        Number.isFinite(CACHE_CONFIG.maxBytes) && CACHE_CONFIG.maxBytes > 0
            ? CACHE_CONFIG.maxBytes
            : 220 * 1024 * 1024;
    const ttlMs =
        Number.isFinite(CACHE_CONFIG.ttlMs) && CACHE_CONFIG.ttlMs > 0
            ? CACHE_CONFIG.ttlMs
            : CACHE_CONFIG.maxAge;
    const cleanupDebounceMs =
        Number.isFinite(CACHE_CONFIG.cleanupDebounceMs) && CACHE_CONFIG.cleanupDebounceMs >= 0
            ? CACHE_CONFIG.cleanupDebounceMs
            : 1500;
    return { maxEntries, maxBytes, ttlMs, cleanupDebounceMs };
}

function createEmptyCacheIndex() {
    return {
        v: CACHE_INDEX_VERSION,
        entries: {}
    };
}

function sanitizeCacheEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const size = Number.isFinite(entry.size) && entry.size >= 0 ? Math.floor(entry.size) : 0;
    const createdAt =
        Number.isFinite(entry.createdAt) && entry.createdAt > 0 ? entry.createdAt : Date.now();
    const lastAccess =
        Number.isFinite(entry.lastAccess) && entry.lastAccess > 0 ? entry.lastAccess : createdAt;
    return { size, createdAt, lastAccess };
}

function loadCacheIndex() {
    try {
        const storage = globalThis.localStorage;
        if (!storage) return memoryIndex;
        const raw = storage.getItem(CACHE_INDEX_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        const index = createEmptyCacheIndex();
        const entries = parsed?.entries;
        if (entries && typeof entries === 'object') {
            for (const [url, value] of Object.entries(entries)) {
                if (typeof url !== 'string' || !url) continue;
                const safe = sanitizeCacheEntry(value);
                if (safe) {
                    index.entries[url] = safe;
                }
            }
        }
        if (memoryIndexDirty) {
            // Reads can still work after quota errors. Merge the unpersisted
            // accesses without discarding a newer revision written by another tab.
            for (const [url, entry] of Object.entries(memoryIndex.entries)) {
                const durable = index.entries[url];
                if (
                    !durable ||
                    entry.createdAt > durable.createdAt ||
                    (entry.createdAt === durable.createdAt && entry.lastAccess > durable.lastAccess)
                ) {
                    index.entries[url] = entry;
                }
            }
        }
        return index;
    } catch {
        return memoryIndex;
    }
}

function persistCacheIndex(index) {
    memoryIndex = index;
    try {
        globalThis.localStorage?.setItem(CACHE_INDEX_STORAGE_KEY, JSON.stringify(index));
        memoryIndexDirty = false;
    } catch {
        memoryIndexDirty = true;
    }
}

function touchCacheIndex(url, size, storedAt = undefined) {
    if (typeof url !== 'string' || !url) return;
    const index = loadCacheIndex();
    const now = Date.now();
    const existing = sanitizeCacheEntry(index.entries[url]);
    const normalizedSize =
        Number.isFinite(size) && size >= 0 ? Math.floor(size) : (existing?.size ?? 0);
    const createdAt = storedAt ?? existing?.createdAt ?? now;
    index.entries[url] = {
        size: normalizedSize,
        createdAt,
        lastAccess: now
    };
    persistCacheIndex(index);
}

function readCacheMetadata(response) {
    const createdAt = Number(response?.headers?.get?.(CACHE_CREATED_AT_HEADER));
    const size = Number(response?.headers?.get?.(CACHE_SIZE_HEADER));
    if (!(createdAt > 0) || !Number.isFinite(createdAt) || !(size > 0) || !Number.isFinite(size)) {
        return null;
    }
    const lastAccess = Number(response.headers.get(CACHE_INITIAL_ACCESS_HEADER));
    return {
        size,
        createdAt,
        lastAccess: Number.isFinite(lastAccess) && lastAccess > 0 ? lastAccess : createdAt
    };
}

function cacheResponseWithMetadata(response, blob, { createdAt, lastAccess = createdAt }) {
    const headers = new Headers(response.headers);
    headers.set(CACHE_CREATED_AT_HEADER, String(createdAt));
    headers.set(CACHE_SIZE_HEADER, String(blob.size));
    headers.set(CACHE_INITIAL_ACCESS_HEADER, String(lastAccess));
    return new Response(blob, {
        status: response.status,
        statusText: response.statusText,
        headers
    });
}

async function readOrMigrateCacheMetadata(cache, request, now) {
    try {
        const response = await cache.match(request);
        if (!response?.ok || response.type === 'opaque') return null;
        const metadata = readCacheMetadata(response);
        if (metadata) return metadata;

        // Older builds put the original response directly into CacheStorage.
        // A worker cannot read the old page-side index, so adopt the entry once.
        const blob = await response.blob();
        const responseDate = Date.parse(response.headers.get('Date'));
        const ageKnown = Number.isFinite(responseDate) && responseDate > 0 && responseDate <= now;
        const entry = {
            size: blob.size,
            createdAt: ageKnown ? responseDate : now,
            lastAccess: ageKnown ? responseDate : 1
        };
        try {
            await cache.put(request, cacheResponseWithMetadata(response, blob, entry));
        } catch {
            // Count the bytes even if storage pressure prevents annotating them.
        }
        return entry;
    } catch {
        return null;
    }
}

function scheduleCacheCleanup() {
    if (_cacheCleanupScheduled) return;
    _cacheCleanupScheduled = true;
    const { cleanupDebounceMs } = getCacheLimits();
    const run = () => {
        _cacheCleanupScheduled = false;
        void runCacheCleanup().catch(() => {});
    };
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(() => run(), {
            timeout: Math.max(1000, cleanupDebounceMs + 500)
        });
    } else {
        setTimeout(run, cleanupDebounceMs);
    }
}

async function runCacheCleanup() {
    if (_cacheCleanupTask) return _cacheCleanupTask;

    _cacheCleanupTask = withIndexLock(async () => {
        const cache = await getCache();
        const { ttlMs, maxEntries, maxBytes } = getCacheLimits();
        const index = loadCacheIndex();
        const now = Date.now();

        // CacheStorage survives worker restarts. Recover worker-written metadata
        // from the cached responses, even if no page has displayed them yet.
        if (typeof cache.keys === 'function') {
            const requests = await cache.keys();
            const urls = new Set(requests.map((request) => request.url));
            for (const url of Object.keys(index.entries)) {
                if (!urls.has(url)) delete index.entries[url];
            }
            for (const request of requests) {
                if (index.entries[request.url]) continue;
                const metadata = await readOrMigrateCacheMetadata(cache, request, now);
                if (metadata) index.entries[request.url] = metadata;
            }
        }

        const toDelete = new Set();
        const activeEntries = [];
        let totalBytes = 0;

        for (const [url, rawEntry] of Object.entries(index.entries)) {
            const entry = sanitizeCacheEntry(rawEntry);
            if (!entry) {
                toDelete.add(url);
                continue;
            }

            if (now - entry.createdAt > ttlMs) {
                toDelete.add(url);
                continue;
            }

            totalBytes += entry.size;
            activeEntries.push([url, entry]);
        }

        activeEntries.sort((a, b) => a[1].lastAccess - b[1].lastAccess);

        while (activeEntries.length > maxEntries || totalBytes > maxBytes) {
            const [url, entry] = activeEntries.shift();
            toDelete.add(url);
            totalBytes -= entry.size;
        }

        let needsRescan = false;
        for (const url of toDelete) {
            try {
                // A worker may have replaced this URL without updating the page index.
                const metadata = readCacheMetadata(await cache.match(url));
                if (metadata && metadata.createdAt !== index.entries[url]?.createdAt) {
                    index.entries[url] = metadata;
                    needsRescan = true;
                    continue;
                }
                await cache.delete(url);
                delete index.entries[url];
            } catch {
                // Keep accounting for an entry if the physical deletion failed.
            }
        }
        persistCacheIndex(index);
        if (needsRescan) scheduleCacheCleanup();
    }).finally(() => {
        _cacheCleanupTask = null;
    });

    return _cacheCleanupTask;
}

function getCache() {
    if (!_cachePromise) {
        _cachePromise = caches
            .open(CACHE_CONFIG.name)
            .then((cache) => {
                if (!_cacheStartupCleanupPlanned) {
                    _cacheStartupCleanupPlanned = true;
                    scheduleCacheCleanup();
                }
                return cache;
            })
            .catch((error) => {
                _cachePromise = null;
                throw error;
            });
    }
    return _cachePromise;
}

async function _matchCacheFirst(url) {
    const cache = await getCache();
    const cached = await cache.match(url);
    return { cache, response: cached || null };
}

// Share the response bytes, while keeping object URL lifetimes independent per layer.
function downloadToCache(cache, url, timeout) {
    if (pendingDownloads.has(url)) return pendingDownloads.get(url);
    const download = (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        let response;
        let blob;
        try {
            response = await fetch(url, { signal: controller.signal });
            if (!response.ok || response.type === 'opaque') {
                throw new Error(t('imageRequestFailed', { status: response.status }));
            }
            blob = await response.blob();
        } finally {
            clearTimeout(timer);
        }

        const createdAt = Date.now();
        const stored = withIndexLock(async () => {
            try {
                await cache.put(url, cacheResponseWithMetadata(response, blob, { createdAt }));
                touchCacheIndex(url, blob.size, createdAt);
                scheduleCacheCleanup();
                return true;
            } catch {
                return false;
            }
        });
        return { blob, stored };
    })();
    pendingDownloads.set(url, download);
    const forget = () => pendingDownloads.delete(url);
    download.then(({ stored }) => stored).then(forget, forget);
    return download;
}

export async function warmCacheUrl(url) {
    if (!url || !/^https?:\/\//i.test(url)) return false;
    try {
        const { cache, response } = await _matchCacheFirst(url);
        if (response && response.type !== 'opaque') return true;
        const { stored } = await downloadToCache(cache, url, 15000);
        return await stored;
    } catch {
        return false;
    }
}

async function cachedObjectUrl(response, url, scope) {
    const blob = await response.blob();
    // Cache accounting must never hold the decoded bytes behind a busy index lock.
    const { createdAt } = readCacheMetadata(response) || {};
    void withIndexLock(() => touchCacheIndex(url, blob.size, createdAt)).then(
        scheduleCacheCleanup,
        () => {}
    );
    return blobUrlManager.create(blob, scope);
}

export async function getCachedObjectUrl(url, scope = 'cache') {
    try {
        const { response } = await _matchCacheFirst(url);
        if (!response || response.type === 'opaque') return null;
        return await cachedObjectUrl(response, url, scope);
    } catch {
        return null;
    }
}

export async function fetchAndCacheObjectUrl(url, scope = 'cache') {
    const { cache, response } = await _matchCacheFirst(url);
    if (response && response.type !== 'opaque') return cachedObjectUrl(response, url, scope);
    const { blob } = await downloadToCache(cache, url, 10000);
    return blobUrlManager.create(blob, scope);
}
