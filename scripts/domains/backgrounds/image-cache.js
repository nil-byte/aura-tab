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
let _cacheIndexMemo = null;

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
    if (_cacheIndexMemo) return _cacheIndexMemo;

    try {
        if (typeof localStorage === 'undefined') {
            _cacheIndexMemo = createEmptyCacheIndex();
            return _cacheIndexMemo;
        }

        const raw = localStorage.getItem(CACHE_INDEX_STORAGE_KEY);
        if (!raw) {
            _cacheIndexMemo = createEmptyCacheIndex();
            return _cacheIndexMemo;
        }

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
        _cacheIndexMemo = index;
        return _cacheIndexMemo;
    } catch {
        _cacheIndexMemo = createEmptyCacheIndex();
        return _cacheIndexMemo;
    }
}

function persistCacheIndex() {
    try {
        if (typeof localStorage === 'undefined') return;
        const index = loadCacheIndex();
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
    persistCacheIndex();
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
        persistCacheIndex();
    }
}

function scheduleCacheCleanup() {
    if (_cacheCleanupScheduled) return;
    _cacheCleanupScheduled = true;
    const { cleanupDebounceMs } = getCacheLimits();
    const run = () => {
        _cacheCleanupScheduled = false;
        void runCacheCleanup();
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

    _cacheCleanupTask = (async () => {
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
    })().finally(() => {
        _cacheCleanupTask = null;
    });

    return _cacheCleanupTask;
}

function getCache() {
    if (!_cachePromise) {
        _cachePromise = caches.open(CACHE_CONFIG.name);
        if (!_cacheStartupCleanupPlanned) {
            _cacheStartupCleanupPlanned = true;
            scheduleCacheCleanup();
        }
    }
    return _cachePromise;
}

async function _matchCacheFirst(url) {
    const cache = await getCache();
    const cached = await cache.match(url);
    return { cache, response: cached || null };
}

export async function getCachedObjectUrl(url, scope = 'cache') {
    try {
        const { response } = await _matchCacheFirst(url);
        if (!response || response.type === 'opaque') return null;
        const blob = await response.blob();
        touchCacheIndex(url, blob.size, { keepCreatedAt: true });
        scheduleCacheCleanup();
        return blobUrlManager.create(blob, scope);
    } catch {
        return null;
    }
}

export async function fetchAndCacheObjectUrl(url, scope = 'cache') {
    const { response: cached } = await _matchCacheFirst(url);
    if (cached && cached.type !== 'opaque') {
        const blob = await cached.blob();
        touchCacheIndex(url, blob.size, { keepCreatedAt: true });
        scheduleCacheCleanup();
        return blobUrlManager.create(blob, scope);
    }
    const cache = await getCache();
    const response = await fetchWithTimeout(url, {}, 10000);
    if (!response.ok) {
        throw new Error(t('imageRequestFailed', { status: response.status }));
    }
    const responseForCache = response.clone();
    cache.put(url, responseForCache).catch(() => {});
    const blob = await response.blob();
    touchCacheIndex(url, blob.size, { keepCreatedAt: false });
    scheduleCacheCleanup();
    return blobUrlManager.create(blob, scope);
}
