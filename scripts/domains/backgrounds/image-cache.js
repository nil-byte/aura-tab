import { CACHE_CONFIG } from './types.js';
import { t } from '../../platform/i18n.js';
import { fetchWithTimeout } from '../../shared/net.js';
import { blobUrlManager } from './blob-url-manager.js';

const CACHE_INDEX_STORAGE_KEY = 'aura:bgCacheIndex:v1';
const CACHE_INDEX_VERSION = 1;

let _cachePromise = null;
let _cacheCleanupScheduled = false;
let _cacheCleanupTask = null;
let _cacheStartupCleanupPlanned = false;
const pendingDownloads = new Map();
let memoryIndex = createEmptyCacheIndex();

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
        const raw = localStorage.getItem(CACHE_INDEX_STORAGE_KEY);
        if (!raw) return createEmptyCacheIndex();

        const parsed = JSON.parse(raw);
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
        return index;
    } catch {
        return memoryIndex;
    }
}

function persistCacheIndex(index) {
    memoryIndex = index;
    try {
        localStorage.setItem(CACHE_INDEX_STORAGE_KEY, JSON.stringify(index));
    } catch {}
}

function touchCacheIndex(url, size, { keepCreatedAt = true } = {}) {
    if (typeof url !== 'string' || !url) return;
    const index = loadCacheIndex();
    const now = Date.now();
    const existing = sanitizeCacheEntry(index.entries[url]);
    const normalizedSize =
        Number.isFinite(size) && size >= 0 ? Math.floor(size) : (existing?.size ?? 0);
    const createdAt = keepCreatedAt ? (existing?.createdAt ?? now) : now;
    index.entries[url] = {
        size: normalizedSize,
        createdAt,
        lastAccess: now
    };
    persistCacheIndex(index);
}

function removeCacheIndexEntries(urls) {
    if (!urls || urls.length === 0) return;
    const index = loadCacheIndex();
    let changed = false;
    for (const url of urls) {
        if (typeof url !== 'string' || !url) continue;
        if (Object.prototype.hasOwnProperty.call(index.entries, url)) {
            delete index.entries[url];
            changed = true;
        }
    }
    if (changed) {
        persistCacheIndex(index);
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

        if (toDelete.size > 0) {
            const urls = Array.from(toDelete);
            await Promise.all(urls.map((url) => cache.delete(url).catch(() => false)));
            removeCacheIndexEntries(urls);
        }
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
        const response = await fetchWithTimeout(url, {}, timeout);
        if (!response.ok || response.type === 'opaque') {
            throw new Error(t('imageRequestFailed', { status: response.status }));
        }
        const writing = cache.put(url, response.clone()).then(
            () => true,
            () => false
        );
        const blob = await response.blob();
        const stored = writing.then(async (ok) => {
            if (ok) {
                await withIndexLock(() =>
                    touchCacheIndex(url, blob.size, { keepCreatedAt: false })
                );
                scheduleCacheCleanup();
            }
            return ok;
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
    void withIndexLock(() => touchCacheIndex(url, blob.size)).then(scheduleCacheCleanup, () => {});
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
