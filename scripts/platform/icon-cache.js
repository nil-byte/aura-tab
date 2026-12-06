import { openIdb, idbRequest, idbBatch, idbCursorAll, idbCursorEach } from '../shared/storage.js';
import { buildIconCacheKey } from '../shared/text.js';
import { runWithTimeout } from '../shared/net.js';
import { browserServices } from './browser-services.js';

const REFRESH_DECODE_TIMEOUT_MS = 3000;

async function canDisplayIcon(blob) {
    let objectUrl;
    try {
        objectUrl = URL.createObjectURL(blob);
        const image = new Image();
        image.src = objectUrl;
        const { timedOut } = await runWithTimeout(image.decode(), REFRESH_DECODE_TIMEOUT_MS);
        return !timedOut;
    } catch {
        return false;
    } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
}

/**
 * Naming convention:
 *   #field  — ES private class fields for encapsulated state
 *   _method — internal helper methods (conventionally private)
 */
class IconCacheManager {
    static CONFIG = {
        DB_NAME: 'aura-tab-icon-cache',
        DB_VERSION: 2,
        STORE_NAME: 'icons',
        MAX_TOTAL_SIZE: 20 * 1024 * 1024,
        MAX_SINGLE_SIZE: 512 * 1024,
        MAX_ENTRIES: 1000,
        DEFAULT_TTL: -1,
        EVICTION_BATCH: 50,
        NEGATIVE_CACHE_TTL: 24 * 60 * 60 * 1000,
        MAX_NEGATIVE_CACHE_SIZE: 200
    };
    static DEGRADED_THRESHOLD = 3;
    static DEGRADED_RETRY_INTERVAL_MS = 10000;
    static MEMORY_CACHE_LIMIT = 250;
    static LAST_ACCESSED_WRITE_INTERVAL_MS = 24 * 60 * 60 * 1000;
    static EVICTION_DEBOUNCE_MS = 2000;

    #db = null;
    #dbPromise = null;
    #destroyed = false;
    #storeUnsubscribe = null;
    #quicklinkDeleteTimers = new Map();
    #pruneTimer = null;
    #evictionTimer = null;
    #evictionInFlight = false;
    #evictionPending = false;
    #initPromise = null;
    #initialized = false;
    #memoryCache = new Map();
    #memoryRevision = 0;
    /** @type {BroadcastChannel | null | undefined} */
    #invalidationChannel;
    #persistedAccess = new WeakMap();
    #pendingAccess = new WeakSet();
    #negativeCache = new Map();
    #initFailed = false;
    #consecutiveFailures = 0;
    #retryAt = 0;

    async init() {
        if (this.#destroyed) return;
        if (this.#initialized) return;
        if (this.#initPromise) return this.#initPromise;

        this.#initPromise = this._doInit();
        try {
            await this.#initPromise;
            this.#initialized = true;
            this.#initFailed = false;
        } catch (error) {
            this.#initFailed = true;
            console.warn(
                '[IconCacheManager] Initialization failed, entering degraded mode:',
                error?.message || error
            );
        } finally {
            this.#initPromise = null;
        }
    }

    async _doInit() {
        await this._openDb();
    }

    #getInvalidationChannel() {
        if (this.#destroyed) return null;
        if (this.#invalidationChannel !== undefined) return this.#invalidationChannel;
        this.#invalidationChannel = null;
        try {
            const Channel = globalThis.window?.BroadcastChannel;
            if (typeof Channel === 'function') {
                const channel = new Channel(`${IconCacheManager.CONFIG.DB_NAME}:invalidate:v1`);
                channel.onmessage = ({ data }) => {
                    if (this.#destroyed) return;
                    if (data?.type === 'clear') {
                        this.#memoryRevision++;
                        this.#memoryCache.clear();
                        this.clearNegativeCache();
                    } else if (data?.type === 'keys' && Array.isArray(data.keys)) {
                        this.#memoryRevision++;
                        for (const key of data.keys) {
                            if (typeof key === 'string') this.#memoryCache.delete(key);
                        }
                    }
                };
                this.#invalidationChannel = channel;
            }
        } catch {
            // If local invalidation is unavailable, do not keep a stale mirror of IndexedDB.
        }
        return this.#invalidationChannel;
    }

    #publishInvalidation(keys = null) {
        this.#memoryRevision++;
        try {
            this.#getInvalidationChannel()?.postMessage(
                keys ? { type: 'keys', keys } : { type: 'clear' }
            );
        } catch {
            // IndexedDB already committed. A notification failure cannot undo it.
            this.#invalidationChannel?.close();
            this.#invalidationChannel = null;
            this.#memoryCache.clear();
        }
    }

    #setMemoryCache(cacheKey, entry) {
        if (!cacheKey || !entry || !this.#getInvalidationChannel()) return;
        if (this.#memoryCache.has(cacheKey)) {
            this.#memoryCache.delete(cacheKey);
        } else if (this.#memoryCache.size >= IconCacheManager.MEMORY_CACHE_LIMIT) {
            const oldestKey = this.#memoryCache.keys().next().value;
            if (oldestKey !== undefined) {
                this.#memoryCache.delete(oldestKey);
            }
        }
        this.#memoryCache.set(cacheKey, entry);
    }

    isDegraded() {
        return this.#initFailed || Date.now() < this.#retryAt;
    }

    isStale(_entry) {
        return IconCacheManager.CONFIG.DEFAULT_TTL !== -1;
    }

    _resetDegradedState() {
        this.#consecutiveFailures = 0;
        this.#retryAt = 0;
    }

    _recordFailure() {
        this.#consecutiveFailures++;
        if (this.#consecutiveFailures >= IconCacheManager.DEGRADED_THRESHOLD) {
            this.#retryAt = Date.now() + IconCacheManager.DEGRADED_RETRY_INTERVAL_MS;
        }
        if (this.#consecutiveFailures === IconCacheManager.DEGRADED_THRESHOLD) {
            console.warn('[IconCacheManager] Entering degraded mode after consecutive failures');
        }
    }

    async _openDb() {
        if (this.#db) return this.#db;
        if (this.#dbPromise) return this.#dbPromise;

        this.#dbPromise = openIdb(
            IconCacheManager.CONFIG.DB_NAME,
            IconCacheManager.CONFIG.DB_VERSION,
            {
                onUpgrade: (db, event) => {
                    const { STORE_NAME } = IconCacheManager.CONFIG;

                    if (event.oldVersion < 2 && db.objectStoreNames.contains(STORE_NAME)) {
                        db.deleteObjectStore(STORE_NAME);
                    }
                    if (!db.objectStoreNames.contains(STORE_NAME)) {
                        const store = db.createObjectStore(STORE_NAME, {
                            keyPath: 'cacheKey'
                        });
                        store.createIndex('lastAccessedAt', 'lastAccessedAt', {
                            unique: false
                        });
                        store.createIndex('cachedAt', 'cachedAt', { unique: false });
                    }
                },
                onClose: () => {
                    console.warn('[IconCacheManager] Database connection closed unexpectedly');
                    this.#db = null;
                    this.#initialized = false;
                },
                onVersionChange: (db) => {
                    console.warn('[IconCacheManager] Database version changed, closing connection');
                    db.close();
                    this.#db = null;
                    this.#initialized = false;
                }
            }
        )
            .then((db) => {
                this.#db = db;
                this.#dbPromise = null;
                return db;
            })
            .catch((error) => {
                this.#dbPromise = null;
                throw error;
            });

        return this.#dbPromise;
    }

    async get(cacheKey) {
        if (this.#destroyed || !cacheKey) return null;
        if (this.isDegraded()) return null;

        const channel = this.#getInvalidationChannel();
        const revision = this.#memoryRevision;
        const cached = channel && this.#memoryCache.get(cacheKey);
        if (cached) {
            const blob = this._reconstructBlob(cached.blob);
            if (blob && blob.size >= 32) {
                const now = Date.now();
                this._updateLastAccessedAtAsync(cacheKey, now, cached);
                cached.lastAccessedAt = now;
                this.#setMemoryCache(cacheKey, cached);
                return cached;
            }
            this.#memoryCache.delete(cacheKey);
        }

        try {
            const db = await this._openDb();
            const { STORE_NAME } = IconCacheManager.CONFIG;
            const entry = await idbRequest(db, STORE_NAME, 'readonly', (store) =>
                store.get(cacheKey)
            );
            this._resetDegradedState();
            if (!entry) return null;

            const blob = this._reconstructBlob(entry.blob);
            if (!blob) {
                console.warn(`[IconCacheManager] Corrupted cache entry for ${cacheKey}, removing`);
                this.delete(cacheKey).catch(() => {});
                return null;
            }
            if (blob.size > 0 && blob.size < 32) {
                console.warn(
                    `[IconCacheManager] Suspiciously small blob (${blob.size} bytes) for ${cacheKey}, removing`
                );
                this.delete(cacheKey).catch(() => {});
                return null;
            }

            const now = Date.now();
            const normalized = {
                blob,
                sourceUrl: entry.sourceUrl || '',
                sourceKind: entry.sourceKind || 'legacy',
                mimeType: entry.mimeType || blob.type || '',
                width: Number(entry.width) || 0,
                height: Number(entry.height) || 0,
                score: Number(entry.score) || 0,
                purpose: entry.purpose || '',
                discoveryVersion: Number(entry.discoveryVersion) || 0,
                cachedAt: entry.cachedAt,
                lastAccessedAt: now,
                size: blob.size
            };
            this.#persistedAccess.set(normalized, entry.lastAccessedAt);
            // A reply that began before invalidation must not warm the LRU again.
            if (revision === this.#memoryRevision) this.#setMemoryCache(cacheKey, normalized);
            this._updateLastAccessedAtAsync(cacheKey, now, normalized);
            return normalized;
        } catch (error) {
            this._recordFailure();
            console.error('[IconCacheManager] get error:', error);
            return null;
        }
    }

    _reconstructBlob(blobData) {
        if (!blobData) return null;
        if (blobData instanceof Blob && blobData.size > 0) {
            return blobData;
        }
        if (blobData instanceof ArrayBuffer && blobData.byteLength > 0) {
            return new Blob([blobData], { type: 'image/png' });
        }
        if (ArrayBuffer.isView(blobData) && blobData.byteLength > 0) {
            return new Blob([/** @type {BlobPart} */ (blobData)], { type: 'image/png' });
        }
        return null;
    }

    _updateLastAccessedAtAsync(cacheKey, timestamp, cached) {
        if (this.#destroyed || !this.#db || this.#pendingAccess.has(cached)) return;
        const persistedAt = this.#persistedAccess.get(cached);
        if (
            Number.isFinite(persistedAt) &&
            persistedAt > 0 &&
            timestamp - persistedAt < IconCacheManager.LAST_ACCESSED_WRITE_INTERVAL_MS
        )
            return;

        try {
            const tx = this.#db.transaction(IconCacheManager.CONFIG.STORE_NAME, 'readwrite');
            const store = tx.objectStore(IconCacheManager.CONFIG.STORE_NAME);
            const request = store.get(cacheKey);
            let wrote = false;
            this.#pendingAccess.add(cached);
            tx.onabort = () => this.#pendingAccess.delete(cached);
            tx.oncomplete = () => {
                this.#pendingAccess.delete(cached);
                if (wrote) this.#persistedAccess.set(cached, timestamp);
            };
            request.onsuccess = () => {
                const entry = request.result;
                if (this.#destroyed || !entry || entry.cachedAt !== cached.cachedAt) return;
                if (entry.lastAccessedAt >= timestamp) {
                    this.#persistedAccess.set(cached, entry.lastAccessedAt);
                    return;
                }
                entry.lastAccessedAt = timestamp;
                store.put(entry);
                wrote = true;
            };
        } catch {
            this.#pendingAccess.delete(cached);
        }
    }

    _scheduleEviction() {
        if (this.#destroyed) return;
        if (this.#evictionInFlight) {
            this.#evictionPending = true;
            return;
        }
        if (this.#evictionTimer) return;
        this.#evictionTimer = setTimeout(() => {
            this.#evictionTimer = null;
            if (this.#destroyed) return;
            void this._evictIfNeeded().catch((error) => {
                console.warn('[IconCacheManager] Post-set eviction failed:', error);
            });
        }, IconCacheManager.EVICTION_DEBOUNCE_MS);
    }

    async set(cacheKey, blob, sourceUrl, metadata = {}) {
        if (this.#destroyed || !cacheKey || !blob) return false;
        if (this.isDegraded()) return false;

        if (!(blob instanceof Blob)) {
            console.warn('[IconCacheManager] Invalid blob type');
            return false;
        }
        const size = blob.size;
        if (size > IconCacheManager.CONFIG.MAX_SINGLE_SIZE) {
            console.warn(
                `[IconCacheManager] Icon too large (${size} bytes), max is ${IconCacheManager.CONFIG.MAX_SINGLE_SIZE} bytes`
            );
            return false;
        }
        if (size === 0) {
            console.warn('[IconCacheManager] Empty blob, skipping cache');
            return false;
        }

        this.#getInvalidationChannel();
        const revision = this.#memoryRevision;
        try {
            const db = await this._openDb();
            const now = Date.now();
            const entry = {
                cacheKey,
                blob,
                sourceUrl: sourceUrl || '',
                sourceKind: metadata.sourceKind || 'legacy',
                mimeType: metadata.mimeType || blob.type || '',
                width: Number(metadata.width) || 0,
                height: Number(metadata.height) || 0,
                score: Number(metadata.score) || 0,
                purpose: metadata.purpose || '',
                discoveryVersion: Number(metadata.discoveryVersion) || 0,
                cachedAt: now,
                lastAccessedAt: now,
                size
            };
            await idbRequest(db, IconCacheManager.CONFIG.STORE_NAME, 'readwrite', (store) =>
                store.put(entry)
            );
            this._resetDegradedState();
            const { cacheKey: _k, ...memEntry } = entry;
            this.#persistedAccess.set(memEntry, entry.lastAccessedAt);
            const canWarm = revision === this.#memoryRevision;
            this.#memoryCache.delete(cacheKey);
            this.#publishInvalidation([cacheKey]);
            if (canWarm) this.#setMemoryCache(cacheKey, memEntry);
            this._scheduleEviction();
            return true;
        } catch (error) {
            this._recordFailure();
            console.error('[IconCacheManager] set error:', error);
            return false;
        }
    }

    async delete(cacheKey) {
        if (this.#destroyed || !cacheKey) return;
        try {
            const db = await this._openDb();
            await idbRequest(db, IconCacheManager.CONFIG.STORE_NAME, 'readwrite', (store) =>
                store.delete(cacheKey)
            );
            this.#memoryCache.delete(cacheKey);
            this.#negativeCache.delete(cacheKey);
            this.#publishInvalidation([cacheKey]);
        } catch (error) {
            console.error('[IconCacheManager] delete error:', error);
        }
    }

    async clear() {
        if (this.#destroyed) return;
        try {
            const db = await this._openDb();
            await idbRequest(db, IconCacheManager.CONFIG.STORE_NAME, 'readwrite', (store) =>
                store.clear()
            );
            this.invalidateMemory();
        } catch (error) {
            console.error('[IconCacheManager] clear error:', error);
        }
    }

    /** Invalidate page-local mirrors after a raw IndexedDB writer commits. */
    invalidateMemory() {
        if (this.#destroyed) return;
        this.#memoryCache.clear();
        this.clearNegativeCache();
        this.#publishInvalidation();
    }

    async getStats() {
        if (this.#destroyed) return { totalSize: 0, entryCount: 0 };
        try {
            const db = await this._openDb();
            const { STORE_NAME } = IconCacheManager.CONFIG;
            let totalSize = 0;
            let entryCount = 0;
            await idbCursorEach(db, STORE_NAME, (entry) => {
                totalSize += this._getEntrySize(entry);
                entryCount++;
            });
            return { totalSize, entryCount };
        } catch (error) {
            console.error('[IconCacheManager] getStats error:', error);
            return { totalSize: 0, entryCount: 0 };
        }
    }

    _getEntrySize(entry) {
        if (typeof entry?.size === 'number' && entry.size > 0) {
            return entry.size;
        }
        const blob = entry?.blob;
        if (blob instanceof Blob) return blob.size;
        if (blob instanceof ArrayBuffer) return blob.byteLength;
        if (ArrayBuffer.isView(blob)) return blob.byteLength;
        if (typeof blob?.size === 'number') return blob.size;
        if (typeof blob?.byteLength === 'number') return blob.byteLength;
        return 0;
    }

    async _evictIfNeeded() {
        if (this.#destroyed) return;
        if (this.#evictionInFlight) {
            this.#evictionPending = true;
            return;
        }
        this.#evictionInFlight = true;
        try {
            const stats = await this.getStats();
            const { MAX_TOTAL_SIZE, MAX_ENTRIES, EVICTION_BATCH } = IconCacheManager.CONFIG;
            const needsEviction =
                stats.totalSize > MAX_TOTAL_SIZE || stats.entryCount > MAX_ENTRIES;
            if (!needsEviction) return;

            const db = await this._openDb();
            const { STORE_NAME } = IconCacheManager.CONFIG;
            const entries = await idbCursorAll(db, STORE_NAME, (store) =>
                store.index('lastAccessedAt').openCursor()
            );

            let currentSize = stats.totalSize;
            let currentCount = stats.entryCount;
            const toEvict = [];
            for (const entry of entries) {
                if (currentSize <= MAX_TOTAL_SIZE && currentCount <= MAX_ENTRIES) break;
                if (toEvict.length >= EVICTION_BATCH) break;
                if (!entry?.cacheKey) continue;
                toEvict.push(entry.cacheKey);
                currentSize -= this._getEntrySize(entry);
                currentCount--;
            }

            if (toEvict.length === 0 || this.#destroyed) return;
            const memoryEntries = toEvict.map((key) => this.#memoryCache.get(key));
            await idbBatch(db, STORE_NAME, (store) => {
                for (const cacheKey of toEvict) store.delete(cacheKey);
            });
            toEvict.forEach((key, i) => {
                if (this.#memoryCache.get(key) === memoryEntries[i]) this.#memoryCache.delete(key);
            });
            this.#publishInvalidation(toEvict);
            if (currentSize > MAX_TOTAL_SIZE || currentCount > MAX_ENTRIES) {
                this.#evictionPending = true;
            }
        } catch (error) {
            console.error('[IconCacheManager] _evictIfNeeded error:', error);
        } finally {
            this.#evictionInFlight = false;
            if (this.#evictionPending) {
                this.#evictionPending = false;
                this._scheduleEviction();
            }
        }
    }

    async _fetchViaBackground(url) {
        if (!url || typeof url !== 'string') return null;
        try {
            return await browserServices.favicon.fetchImage(url);
        } catch (error) {
            console.error('[IconCacheManager] _fetchViaBackground error:', error);
            return null;
        }
    }

    async refreshIcon(cacheKey, urls = []) {
        if (this.#destroyed || !cacheKey) return false;
        try {
            let urlsToTry = urls;
            if (!urlsToTry || urlsToTry.length === 0) {
                const existingEntry = await this.get(cacheKey);
                if (existingEntry?.sourceUrl) {
                    urlsToTry = [existingEntry.sourceUrl];
                }
            }
            if (!urlsToTry || urlsToTry.length === 0) {
                console.warn('[IconCacheManager] refreshIcon: no URLs to try');
                return false;
            }

            for (const url of urlsToTry) {
                const blob = await this._fetchViaBackground(url);
                if (!blob) continue;
                if (blob.size > IconCacheManager.CONFIG.MAX_SINGLE_SIZE) {
                    console.warn(
                        `[IconCacheManager] Refreshed icon too large (${blob.size} bytes), skipping`
                    );
                    continue;
                }
                if (!(await canDisplayIcon(blob))) continue;
                const success = await this.set(cacheKey, blob, url);
                if (success) return true;
            }

            console.warn('[IconCacheManager] refreshIcon: all URLs failed, keeping old cache');
            return false;
        } catch (error) {
            console.error('[IconCacheManager] refreshIcon error:', error);
            return false;
        }
    }

    subscribeToStore(store) {
        if (this.#destroyed || !store || typeof store.subscribe !== 'function') return;
        if (this.#storeUnsubscribe) {
            this.#storeUnsubscribe();
            this.#storeUnsubscribe = null;
        }

        this.#storeUnsubscribe = store.subscribe((event, data) => {
            if (this.#destroyed) return;

            if (event === 'itemDeleted' && data?.item?.url) {
                this._scheduleQuicklinkDeletedCleanup(data.item, store);
            }
            if (event === 'itemUpdated' && data?.previousItem?.url) {
                const previousCacheKey = this._buildCacheKeyFromItem(data.previousItem);
                const nextCacheKey = this._buildCacheKeyFromItem(data.item);
                if (previousCacheKey && previousCacheKey !== nextCacheKey) {
                    this._scheduleQuicklinkDeletedCleanup(data.previousItem, store);
                }
            }
            if (event === 'itemsBulkDeleted' && Array.isArray(data?.items)) {
                for (const item of data.items) {
                    if (item?.url) {
                        this._scheduleQuicklinkDeletedCleanup(item, store);
                    }
                }
            }

            if (
                event === 'itemDeleted' ||
                event === 'itemUpdated' ||
                event === 'itemsBulkDeleted'
            ) {
                this._scheduleOrphanPrune(store);
            }
        });

        this._scheduleOrphanPrune(store, { delay: 800 });
    }

    _buildCacheKeyFromItem(item) {
        if (!item?.url) return '';
        return buildIconCacheKey(item.url, item.icon || '');
    }

    _scheduleQuicklinkDeletedCleanup(deletedItem, store) {
        const cacheKey = this._buildCacheKeyFromItem(deletedItem);
        if (!cacheKey) return;

        const existingTimer = this.#quicklinkDeleteTimers.get(cacheKey);
        if (existingTimer) {
            clearTimeout(existingTimer);
            this.#quicklinkDeleteTimers.delete(cacheKey);
        }

        const timerId = setTimeout(() => {
            this.#quicklinkDeleteTimers.delete(cacheKey);
            void this._cleanupQuicklinkCacheIfUnused(cacheKey, store);
        }, 5000);
        this.#quicklinkDeleteTimers.set(cacheKey, timerId);
    }

    async _cleanupQuicklinkCacheIfUnused(cacheKey, store) {
        if (!cacheKey || this.#destroyed) return;

        try {
            const hasOtherWithSameCacheKey = () => {
                const allItems = store.getAllItemsFlat?.() ?? store.getAllItems?.() ?? [];
                return allItems.some((item) => this._buildCacheKeyFromItem(item) === cacheKey);
            };

            if (hasOtherWithSameCacheKey()) return;
            await new Promise((resolve) => setTimeout(resolve, 250));
            if (this.#destroyed) return;
            if (hasOtherWithSameCacheKey()) return;

            await this.delete(cacheKey);
        } catch (error) {
            console.error('[IconCacheManager] _cleanupQuicklinkCacheIfUnused error:', error);
        }
    }

    _scheduleOrphanPrune(store, { delay = 2500 } = {}) {
        if (this.#destroyed || !store) return;

        if (this.#pruneTimer) {
            clearTimeout(this.#pruneTimer);
            this.#pruneTimer = null;
        }

        this.#pruneTimer = setTimeout(() => {
            this.#pruneTimer = null;
            void this.pruneUnreferencedQuicklinkIcons(store);
        }, delay);
    }

    async pruneUnreferencedQuicklinkIcons(store) {
        if (this.#destroyed || (!store?.getAllItemsFlat && !store?.getAllItems)) return 0;

        try {
            const db = await this._openDb();
            const entries =
                (await idbRequest(
                    db,
                    IconCacheManager.CONFIG.STORE_NAME,
                    'readonly',
                    (objectStore) => objectStore.getAllKeys()
                )) || [];
            if (this.#destroyed) return 0;

            // A quick link can be restored or added while IndexedDB is scanning.
            const allItems = store.getAllItemsFlat?.() ?? store.getAllItems?.() ?? [];
            const referencedKeys = new Set(
                allItems.map((item) => this._buildCacheKeyFromItem(item)).filter(Boolean)
            );

            for (const cacheKey of [...this.#negativeCache.keys()]) {
                if (!referencedKeys.has(cacheKey)) {
                    this.#negativeCache.delete(cacheKey);
                }
            }

            const orphanKeys = entries.filter(
                (cacheKey) =>
                    typeof cacheKey === 'string' && cacheKey && !referencedKeys.has(cacheKey)
            );

            if (orphanKeys.length === 0) return 0;

            await idbBatch(db, IconCacheManager.CONFIG.STORE_NAME, (objectStore) => {
                for (const cacheKey of orphanKeys) {
                    objectStore.delete(cacheKey);
                }
            });

            for (const cacheKey of orphanKeys) {
                this.#negativeCache.delete(cacheKey);
                this.#memoryCache.delete(cacheKey);
            }

            this.#publishInvalidation(orphanKeys);
            return orphanKeys.length;
        } catch (error) {
            console.error('[IconCacheManager] pruneUnreferencedQuicklinkIcons error:', error);
            return 0;
        }
    }

    destroy() {
        if (this.#destroyed) return;
        this.#destroyed = true;
        this.#invalidationChannel?.close();
        this.#invalidationChannel = null;

        if (this.#storeUnsubscribe) {
            this.#storeUnsubscribe();
            this.#storeUnsubscribe = null;
        }
        for (const timerId of this.#quicklinkDeleteTimers.values()) {
            clearTimeout(timerId);
        }
        this.#quicklinkDeleteTimers.clear();
        if (this.#pruneTimer) {
            clearTimeout(this.#pruneTimer);
            this.#pruneTimer = null;
        }
        if (this.#evictionTimer) {
            clearTimeout(this.#evictionTimer);
            this.#evictionTimer = null;
        }

        this.#memoryCache.clear();
        this.#negativeCache.clear();
        if (this.#db) {
            this.#db.close();
            this.#db = null;
        }
        this.#dbPromise = null;
        this.#initPromise = null;
        this.#initialized = false;
        this.#initFailed = false;
    }

    get isDestroyed() {
        return this.#destroyed;
    }

    isInNegativeCache(cacheKey) {
        if (!cacheKey || this.#destroyed) return false;
        const failedAt = this.#negativeCache.get(cacheKey);
        if (!failedAt) return false;

        const age = Date.now() - failedAt;
        if (age > IconCacheManager.CONFIG.NEGATIVE_CACHE_TTL) {
            this.#negativeCache.delete(cacheKey);
            return false;
        }
        return true;
    }

    addToNegativeCache(cacheKey) {
        if (!cacheKey || this.#destroyed) return;
        this._cleanupNegativeCache();
        this.#negativeCache.set(cacheKey, Date.now());
    }

    removeFromNegativeCache(cacheKey) {
        if (!cacheKey) return;
        this.#negativeCache.delete(cacheKey);
    }

    _cleanupNegativeCache() {
        const now = Date.now();
        const ttl = IconCacheManager.CONFIG.NEGATIVE_CACHE_TTL;
        const maxSize = IconCacheManager.CONFIG.MAX_NEGATIVE_CACHE_SIZE;

        for (const [cacheKey, failedAt] of this.#negativeCache) {
            if (now - failedAt > ttl) {
                this.#negativeCache.delete(cacheKey);
            }
        }
        if (this.#negativeCache.size > maxSize) {
            const entries = [...this.#negativeCache.entries()].sort((a, b) => a[1] - b[1]);
            const toDelete = entries.slice(0, this.#negativeCache.size - maxSize);
            for (const [cacheKey] of toDelete) {
                this.#negativeCache.delete(cacheKey);
            }
        }
    }

    clearNegativeCache() {
        this.#negativeCache.clear();
    }
}

export const iconCache = new IconCacheManager();
export { IconCacheManager };
