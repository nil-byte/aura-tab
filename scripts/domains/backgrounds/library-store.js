import { clamp, isPlainObject } from '../../shared/text.js';
import { browserServices } from '../../platform/browser-services.js';
import { CACHE_CONFIG } from './types.js';

const LIBRARY_ITEMS_KEY = 'libraryItems';
const LIBRARY_ITEMS_WRITE_ID_KEY = 'libraryItemsWriteId';
const LIBRARY_DOWNLOAD_QUEUE_KEY = 'libraryDownloadQueueV1';
const QUEUE_CLAIM_LEASE_MS = 120 * 1000;
const QUEUE_STORAGE_RETRY_MS = 60 * 1000;
const namedLockTasks = new Map();

async function findCachedBackgroundBlob(urls = []) {
    if (typeof caches === 'undefined') return null;
    const candidates = [
        ...new Set(urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)))
    ];
    if (candidates.length === 0) return null;
    try {
        const cache = await caches.open(CACHE_CONFIG.name);
        for (const candidateUrl of candidates) {
            const match = await cache.match(candidateUrl);
            if (match && match.ok && match.type !== 'opaque') {
                const blob = await match.blob();
                if (blob && blob.size > 0) return blob;
            }
        }
    } catch {}
    return null;
}

function safeString(value, fallback = '') {
    return typeof value === 'string' ? value : fallback;
}

function isHttpUrl(value) {
    return (
        typeof value === 'string' && (value.startsWith('https://') || value.startsWith('http://'))
    );
}

class LibraryStore {
    constructor() {
        this._items = new Map();
        this._initialized = false;
        this._pendingSave = null;
        this._storageListenerInitialized = false;
        this._storageChangeHandler = null;
        this._lastWriteId = null;
        this._processingQueue = false;
        this._pendingDownloadsRetry = null;
    }

    async _withNamedLock(name, fn) {
        // Serialize this page even if Web Locks are unavailable or an acquisition fails.
        const previous = namedLockTasks.get(name) || Promise.resolve();
        const task = previous.catch(() => {}).then(() => this._requestNamedLock(name, fn));
        namedLockTasks.set(name, task);
        try {
            return await task;
        } finally {
            if (namedLockTasks.get(name) === task) namedLockTasks.delete(name);
        }
    }

    async _requestNamedLock(name, fn) {
        const locks = globalThis?.navigator?.locks;
        if (locks && typeof locks.request === 'function') {
            let taskStarted = false;
            try {
                return await locks.request(name, { mode: 'exclusive' }, async () => {
                    taskStarted = true;
                    return fn();
                });
            } catch (error) {
                if (taskStarted) throw error;
                console.warn(
                    `[LibraryStore] ${name} lock unavailable, continuing without it:`,
                    error
                );
            }
        }
        return fn();
    }

    async _withLock(fn) {
        return this._withNamedLock('aura-tab:library', fn);
    }

    async _withQueueLock(fn) {
        return this._withNamedLock('aura-tab:library-download', fn);
    }

    _toValidatedMap(obj) {
        const map = new Map();
        for (const [id, item] of Object.entries(obj || {})) {
            if (this._validateItem(item)) {
                map.set(id, item);
            }
        }
        return map;
    }

    _validateItem(item) {
        if (!item || typeof item !== 'object') return false;
        if (typeof item.id !== 'string' || !item.id) return false;
        if (item.kind !== 'remote' && item.kind !== 'local') return false;
        if (typeof item.favoritedAt !== 'string') return false;
        if (item.kind === 'remote') {
            const remote = isPlainObject(item.remote) ? item.remote : null;
            if (!remote) return true;
            const rawUrl = safeString(remote.rawUrl, '');
            const downloadUrl = safeString(remote.downloadUrl, '');
            return Boolean(rawUrl || downloadUrl);
        }
        if (item.kind === 'local') {
            return typeof item.localFileId === 'string' && Boolean(item.localFileId);
        }
        return false;
    }

    async _readStorageObject() {
        const { [LIBRARY_ITEMS_KEY]: data = {} } = await browserServices.storage.local.get({
            [LIBRARY_ITEMS_KEY]: {}
        });
        return isPlainObject(data) ? data : {};
    }

    async _writeMapToStorage(map) {
        if (this._pendingSave) {
            await this._pendingSave;
        }

        const data = Object.fromEntries(map);
        const writeId =
            globalThis.crypto?.randomUUID?.() ??
            `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        this._lastWriteId = writeId;
        this._pendingSave = (async () => {
            try {
                await browserServices.storage.writeLibraryItems(data, writeId);
            } finally {
                this._pendingSave = null;
            }
        })();

        await this._pendingSave;
    }

    async init({ scheduleDownloads = true } = {}) {
        if (this._initialized) return;
        const data = await this._readStorageObject();
        this._items = this._toValidatedMap(data);
        this._initialized = true;
        this._initStorageListener();

        if (scheduleDownloads) {
            this._schedulePendingDownloads();
        }
    }

    _initStorageListener() {
        if (this._storageListenerInitialized) return;
        this._storageListenerInitialized = true;

        this._storageChangeHandler = (changes, areaName) => {
            if (areaName !== 'local' || !changes[LIBRARY_ITEMS_KEY]) return;
            const next = changes[LIBRARY_ITEMS_KEY].newValue || {};
            this._items = this._toValidatedMap(next);
            const writeId = changes[LIBRARY_ITEMS_WRITE_ID_KEY]?.newValue;
            if (writeId && this._lastWriteId && writeId === this._lastWriteId) return;
            this._schedulePendingDownloads();
        };
        browserServices.storage.addChangeListener(this._storageChangeHandler);
    }

    get(id) {
        return this._items.get(id) || null;
    }

    has(id) {
        return this._items.has(id);
    }

    count() {
        return this._items.size;
    }

    getAll({ provider } = {}) {
        const out = [];
        for (const item of this._items.values()) {
            if (provider && item.provider !== provider) continue;
            out.push(item);
        }
        return out;
    }

    async remove(id) {
        await this.init({ scheduleDownloads: false });
        if (!id) return false;

        return await this._withLock(async () => {
            const currentObj = await this._readStorageObject();
            const current = this._toValidatedMap(currentObj);
            if (!current.has(id)) {
                this._items = current;
                return false;
            }
            current.delete(id);
            await this._writeMapToStorage(current);
            this._items = current;
            return true;
        });
    }

    async upsert(item) {
        await this.init({ scheduleDownloads: false });
        if (!this._validateItem(item)) return false;

        return await this._withLock(async () => {
            const currentObj = await this._readStorageObject();
            const current = this._toValidatedMap(currentObj);
            current.set(item.id, item);
            await this._writeMapToStorage(current);
            this._items = current;
            return true;
        });
    }

    async addRemoteFavoriteFromBackground(background, { provider, thumbParams } = {}) {
        await this.init({ scheduleDownloads: false });

        const id = safeString(background?.id, '');
        if (!id) return false;

        const downloadCandidate = safeString(background?.downloadUrl, '');
        const fullCandidate = downloadCandidate || safeString(background?.urls?.full, '');
        const downloadUrl = downloadCandidate || fullCandidate;
        const smallCandidate = safeString(background?.urls?.small, '');

        const resolvedProvider =
            safeString(provider, '') || safeString(background?.provider, '') || 'unsplash';

        const item = {
            id,
            kind: 'remote',
            provider: resolvedProvider,
            remote: {
                rawUrl: fullCandidate,
                downloadUrl,
                smallUrl: smallCandidate,
                thumbParams: safeString(thumbParams, '')
            },
            favoritedAt: new Date().toISOString(),
            downloadState:
                isHttpUrl(fullCandidate) || isHttpUrl(downloadUrl) ? 'pending' : 'invalid_source'
        };

        const ok = await this.upsert(item);
        if (ok && item.downloadState === 'pending') {
            try {
                await this.enqueueDownload(id);
            } catch (error) {
                this._retryPendingDownloads(error);
            }
        }
        return ok;
    }

    async addLocalFavoriteFromBackground(background) {
        await this.init({ scheduleDownloads: false });
        const id = safeString(background?.id, '');
        if (!id) return false;

        const item = {
            id,
            kind: 'local',
            provider: 'files',
            localFileId: id,
            favoritedAt: new Date().toISOString(),
            downloadState: 'ready'
        };
        return await this.upsert(item);
    }

    async enqueueDownloads(ids = []) {
        const normalizedIds = [
            ...new Set((ids || []).filter((id) => typeof id === 'string' && id))
        ];
        if (normalizedIds.length === 0) return;
        await this.init({ scheduleDownloads: false });

        await this._withQueueLock(async () => {
            const { [LIBRARY_DOWNLOAD_QUEUE_KEY]: raw = {} } =
                await browserServices.storage.local.get({
                    [LIBRARY_DOWNLOAD_QUEUE_KEY]: {}
                });
            const queue = isPlainObject(raw) ? { ...raw } : {};
            const now = Date.now();
            const missing = normalizedIds.filter((id) => !isPlainObject(queue[id]));
            if (missing.length === 0) return;
            for (const id of missing) queue[id] = { attempts: 0, nextAt: now };
            await browserServices.storage.local.set({
                [LIBRARY_DOWNLOAD_QUEUE_KEY]: queue
            });
        });

        this._scheduleQueuePump();
    }

    async enqueueDownload(id) {
        if (!id) return;
        await this.enqueueDownloads([id]);
    }

    _scheduleQueuePump(delayMs = 0) {
        const schedule = (fn) => {
            if (delayMs > 0) {
                setTimeout(fn, delayMs);
                return;
            }
            if (typeof requestIdleCallback === 'function') {
                requestIdleCallback(fn, { timeout: 800 });
                return;
            }
            setTimeout(fn, 0);
        };
        schedule(() => void this.processQueue());
    }

    _schedulePendingDownloads() {
        const pending = [];
        for (const item of this._items.values()) {
            if (item.kind !== 'remote') continue;
            if (item.downloadState !== 'pending' && item.downloadState !== 'failed') continue;
            pending.push(item.id);
        }
        if (pending.length === 0) return;
        void this.enqueueDownloads(pending).catch((error) => this._retryPendingDownloads(error));
    }

    _retryPendingDownloads(error) {
        if (this._pendingDownloadsRetry !== null) return;
        console.warn('[LibraryStore] Download enqueue failed, will retry:', error);
        this._pendingDownloadsRetry = setTimeout(() => {
            this._pendingDownloadsRetry = null;
            this._schedulePendingDownloads();
        }, QUEUE_STORAGE_RETRY_MS);
    }

    _computeNextQueueDelayMs(queue) {
        const remainingNextAts = Object.values(queue || {})
            .map((meta) => (isPlainObject(meta) ? Number(meta.nextAt) || 0 : 0))
            .filter((v) => Number.isFinite(v));
        if (remainingNextAts.length === 0) return null;
        const earliest = Math.min(...remainingNextAts);
        return Math.max(0, earliest - Date.now());
    }

    async processQueue() {
        if (this._processingQueue) return;
        this._processingQueue = true;
        let nextScheduleDelayMs = null;

        try {
            await this.init({ scheduleDownloads: false });

            // Phase A: Briefly lock queue storage only to claim the next due item.
            const claimed = await this._withQueueLock(async () => {
                const state = await browserServices.storage.local.get({
                    [LIBRARY_DOWNLOAD_QUEUE_KEY]: {}
                });
                const queue = isPlainObject(state[LIBRARY_DOWNLOAD_QUEUE_KEY])
                    ? { ...state[LIBRARY_DOWNLOAD_QUEUE_KEY] }
                    : {};
                const now = Date.now();
                const entries = Object.entries(queue)
                    .map(([id, meta]) => ({ id, meta: isPlainObject(meta) ? meta : {} }))
                    .filter((e) => typeof e.id === 'string' && e.id)
                    .sort((a, b) => (Number(a.meta.nextAt) || 0) - (Number(b.meta.nextAt) || 0));

                if (entries.length === 0) {
                    return { action: 'done', delayMs: null };
                }

                const next = entries.find((e) => (Number(e.meta.nextAt) || 0) <= now);
                if (!next) {
                    return { action: 'done', delayMs: this._computeNextQueueDelayMs(queue) };
                }

                const id = next.id;
                const item = (await this._readStorageObject())[id];
                if (!item || item.kind !== 'remote') {
                    delete queue[id];
                    await browserServices.storage.local.set({
                        [LIBRARY_DOWNLOAD_QUEUE_KEY]: queue
                    });
                    return { action: 'done', delayMs: this._computeNextQueueDelayMs(queue) };
                }

                const remote = isPlainObject(item.remote) ? item.remote : {};
                const url = safeString(remote.downloadUrl, '') || safeString(remote.rawUrl, '');
                const attempts = clamp(Number(next.meta.attempts) || 0, 0, 20);
                const token = globalThis.crypto?.randomUUID?.() ?? `${now}-${Math.random()}`;
                queue[id] = { attempts, nextAt: now + QUEUE_CLAIM_LEASE_MS, token };
                await browserServices.storage.local.set({
                    [LIBRARY_DOWNLOAD_QUEUE_KEY]: queue
                });

                return {
                    action: 'download',
                    id,
                    item,
                    remote,
                    url,
                    attempts,
                    token
                };
            });

            if (!claimed || claimed.action === 'done') {
                nextScheduleDelayMs = claimed?.delayMs ?? null;
                return;
            }

            // Phase B: Fetch and decode outside the queue and library locks.
            const { id, item, remote, url, attempts, token } = claimed;
            const invalid = !isHttpUrl(url);
            let failureMessage = invalid ? 'invalid_url' : null;
            let assetsStore;
            let fullToSave;
            let thumbnailToSave;
            try {
                if (!invalid) {
                    ({ assetsStore } = await import('./assets-store.js'));
                    await assetsStore.init();

                    const hasThumb = await assetsStore.hasThumbnail(id);
                    const hasFull = await assetsStore.hasFullImage(id);

                    if (!hasThumb || !hasFull) {
                        let fullBlob = await findCachedBackgroundBlob([
                            remote.rawUrl,
                            url,
                            remote.downloadUrl
                        ]);
                        if (!fullBlob) {
                            fullBlob = await assetsStore.downloadFullImage(url);
                        }
                        if (!fullBlob) {
                            throw new Error('full_download_failed');
                        }

                        if (!hasThumb) {
                            thumbnailToSave = await assetsStore.compressBlobToThumbnail(fullBlob);
                            if (!thumbnailToSave) {
                                throw new Error('thumbnail_failed');
                            }
                        }
                        if (!hasFull) fullToSave = fullBlob;
                    }
                }
            } catch (error) {
                failureMessage = safeString(error?.message, 'failed');
            }

            // Phase C: Commit only while this claim still owns the queue entry.
            nextScheduleDelayMs = await this._withQueueLock(async () => {
                const state = await browserServices.storage.local.get({
                    [LIBRARY_DOWNLOAD_QUEUE_KEY]: {}
                });
                const queue = isPlainObject(state[LIBRARY_DOWNLOAD_QUEUE_KEY])
                    ? { ...state[LIBRARY_DOWNLOAD_QUEUE_KEY] }
                    : {};

                if (queue[id]?.token !== token) return this._computeNextQueueDelayMs(queue);

                const stillFavorited = await this._withLock(async () => {
                    const current = this._toValidatedMap(await this._readStorageObject());
                    const latest = current.get(id);
                    if (
                        latest?.kind !== 'remote' ||
                        latest.favoritedAt !== item.favoritedAt ||
                        latest.remote?.downloadUrl !== remote.downloadUrl ||
                        latest.remote?.rawUrl !== remote.rawUrl
                    ) {
                        // If the ID was re-favorited, let a new job handle the new item.
                        return latest?.kind === 'remote' ? 'replaced' : 'removed';
                    }

                    if (!failureMessage) {
                        try {
                            if (
                                thumbnailToSave &&
                                !(await assetsStore.saveThumbnail(id, thumbnailToSave, {
                                    provider: item.provider,
                                    sourceUrl: url
                                }))
                            )
                                throw new Error('thumbnail_save_failed');
                            if (fullToSave && !(await assetsStore.saveFullImage(id, fullToSave))) {
                                throw new Error('full_save_failed');
                            }
                        } catch (error) {
                            failureMessage = safeString(error?.message, 'failed');
                        }
                    }

                    current.set(id, {
                        ...latest,
                        downloadState: invalid
                            ? 'invalid_source'
                            : failureMessage
                              ? 'failed'
                              : 'ready',
                        lastError: failureMessage || ''
                    });
                    await this._writeMapToStorage(current);
                    this._items = current;
                    return 'current';
                });

                if (stillFavorited === 'replaced') {
                    queue[id] = { attempts: 0, nextAt: Date.now() };
                } else if (stillFavorited === 'current' && failureMessage && !invalid) {
                    const nextAttempts = clamp(attempts + 1, 1, 20);
                    const backoffMs = Math.min(
                        24 * 60 * 60 * 1000,
                        Math.max(60 * 1000, 2 ** Math.min(12, nextAttempts) * 1000)
                    );
                    queue[id] = { attempts: nextAttempts, nextAt: Date.now() + backoffMs };
                } else {
                    delete queue[id];
                }

                await browserServices.storage.local.set({
                    [LIBRARY_DOWNLOAD_QUEUE_KEY]: queue
                });
                return this._computeNextQueueDelayMs(queue);
            });
        } catch (error) {
            // Preserve the persisted claim/backoff and let the next pump reclaim it
            // after its lease if this step failed before the queue commit.
            nextScheduleDelayMs = QUEUE_STORAGE_RETRY_MS;
            console.warn('[LibraryStore] Download queue interrupted, will retry:', error);
        } finally {
            this._processingQueue = false;
            if (nextScheduleDelayMs !== null) {
                this._scheduleQueuePump(nextScheduleDelayMs);
            }
        }
    }
}

export const libraryStore = new LibraryStore();
