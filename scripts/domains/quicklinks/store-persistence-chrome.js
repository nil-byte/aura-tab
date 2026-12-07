import { browserServices } from '../../platform/browser-services.js';
import { setStorageInChunks } from '../../shared/storage.js';
import { CONFIG, PHOTOS_ITEM_ID, SETTINGS_ITEM_ID, STORE_ERROR_CODES } from './store-schema.js';

const syncStorage = browserServices.storage.sync;
const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

function utf8ByteLength(str) {
    if (utf8Encoder) {
        return utf8Encoder.encode(str).byteLength;
    }
    try {
        return new Blob([str]).size;
    } catch {
        return str.length * 2;
    }
}

function syncBytes(data) {
    return Object.entries(data).reduce(
        (total, [key, value]) =>
            total + utf8ByteLength(key) + utf8ByteLength(JSON.stringify(value)),
        0
    );
}

const CHROME_STORAGE_KEYS = Object.freeze({
    STORAGE_REVISION_KEY: 'quicklinksRevision',
    ACTIVE_SET_KEY: 'quicklinksActiveSet',
    CHUNK_SET_PREFIX: 'quicklinksChunkSet_'
});
const COMMIT_BASELINE_KEYS = [
    'quicklinksItems',
    'quicklinksDockPins',
    'quicklinksTags',
    CHROME_STORAGE_KEYS.STORAGE_REVISION_KEY,
    CHROME_STORAGE_KEYS.ACTIVE_SET_KEY
];
const COMMIT_BASELINE_CHANGED = '[Store] Quicklinks changed before publish';

// Chrome stores link entities in immutable chunk sets (quicklinksActiveSet / quicklinksChunkSet_*).
export const CHROME_PERSISTENCE = {
    _trackItemDataChange(changes) {
        const pointer = changes[CHROME_STORAGE_KEYS.ACTIVE_SET_KEY];
        // Remember the announced set before the async read. A late chunk event can arrive
        // while that read is still resolving. Unpublished staging writes remain silent.
        if (pointer) this._announcedActiveSetId = pointer.newValue ?? null;
    },
    _isItemDataChangeKey(key, changes) {
        const setId = this._extractChunkSetId(key);
        return (
            key.startsWith(CONFIG.LINK_PREFIX) ||
            key === CHROME_STORAGE_KEYS.ACTIVE_SET_KEY ||
            (setId !== null &&
                changes?.[key]?.newValue !== undefined &&
                (setId === this._pendingActiveSetId || setId === this._announcedActiveSetId))
        );
    },
    _generateStorageRevision() {
        if (globalThis.crypto?.randomUUID) {
            return globalThis.crypto.randomUUID();
        }
        return `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    },
    _generateChunkSetId() {
        if (globalThis.crypto?.randomUUID) {
            return globalThis.crypto.randomUUID().replace(/-/g, '');
        }
        return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
    },
    _chunkSetIndexKey(setId) {
        return `${CHROME_STORAGE_KEYS.CHUNK_SET_PREFIX}${setId}_index`;
    },
    _chunkSetChunkKey(setId, index) {
        return `${CHROME_STORAGE_KEYS.CHUNK_SET_PREFIX}${setId}_${index}`;
    },
    _isChunkSetChunkKey(key, setId) {
        if (typeof key !== 'string' || typeof setId !== 'string' || !setId) return false;
        const prefix = `${CHROME_STORAGE_KEYS.CHUNK_SET_PREFIX}${setId}_`;
        if (!key.startsWith(prefix)) return false;
        const suffix = key.slice(prefix.length);
        return /^\d+$/.test(suffix);
    },
    _extractChunkSetId(key) {
        if (typeof key !== 'string' || !key.startsWith(CHROME_STORAGE_KEYS.CHUNK_SET_PREFIX)) {
            return null;
        }
        const suffix = key.slice(CHROME_STORAGE_KEYS.CHUNK_SET_PREFIX.length);
        const markerIndex = suffix.lastIndexOf('_');
        if (markerIndex <= 0) return null;
        const setId = suffix.slice(0, markerIndex);
        const marker = suffix.slice(markerIndex + 1);
        if (!setId) return null;
        if (marker === 'index' || /^\d+$/.test(marker)) {
            return setId;
        }
        return null;
    },
    async _removeSyncInBatches(keys, batchSize = 200) {
        if (!Array.isArray(keys) || keys.length === 0) return;
        const safe = keys.filter(Boolean);
        for (let i = 0; i < safe.length; i += batchSize) {
            await syncStorage.remove(safe.slice(i, i + batchSize));
        }
    },
    _isMissingLayoutEntity(id, itemsById) {
        return id !== CONFIG.PAGE_BREAK && !this._isSystemItemId(id) && !itemsById.has(id);
    },
    _readStoredLayout(data, itemsById) {
        const rawItems = this._normalizeItems(data.quicklinksItems);
        const unresolvedIds = new Set(
            rawItems.filter((id) => this._isMissingLayoutEntity(id, itemsById))
        );
        const items = unresolvedIds.size
            ? this._normalizeItemsStructure(rawItems.filter((id) => !unresolvedIds.has(id)))
            : rawItems;
        return { rawItems, items, unresolvedIds };
    },
    _retainUnresolvedLayoutRefs({ rawItems, items, unresolvedIds }, nextItems, idsToRemove = []) {
        if (!unresolvedIds.size) return nextItems;
        if (
            this._arraysEqual(items, nextItems) &&
            !idsToRemove.some((id) => unresolvedIds.has(id))
        ) {
            return rawItems;
        }
        const nextIds = new Set(nextItems);
        const removed = new Set(idsToRemove);
        const before = new Map();
        const after = new Map();
        const splitPages = (entries) => {
            const pages = [[]];
            for (const id of entries) {
                if (id === CONFIG.PAGE_BREAK) pages.push([]);
                else pages.at(-1).push(id);
            }
            return pages;
        };
        const rawPages = splitPages(rawItems);
        const nextPages = splitPages(nextItems);
        const hiddenPages = new Map();
        for (let index = 0; index < rawPages.length; index++) {
            let pending = [];
            let lastAnchor = null;
            for (const id of rawPages[index]) {
                if (nextIds.has(id)) {
                    if (pending.length) before.set(id, pending);
                    pending = [];
                    lastAnchor = id;
                } else if (unresolvedIds.has(id) && !removed.has(id)) {
                    pending.push(id);
                }
            }
            if (!pending.length) continue;
            if (lastAnchor) {
                after.set(lastAnchor, pending);
            } else {
                const nextAnchor = rawPages
                    .slice(index + 1)
                    .flat()
                    .find((id) => nextIds.has(id));
                const pageIndex = nextPages.findIndex((page) => page.includes(nextAnchor));
                const slot = pageIndex < 0 ? nextPages.length : pageIndex;
                hiddenPages.set(slot, [...(hiddenPages.get(slot) ?? []), pending]);
            }
        }
        // Hidden-only pages may survive, but must never introduce a visible page boundary.
        const pages = [];
        for (let index = 0; index <= nextPages.length; index++) {
            pages.push(...(hiddenPages.get(index) ?? []));
            if (index < nextPages.length) {
                pages.push(
                    nextPages[index].flatMap((id) => [
                        ...(before.get(id) ?? []),
                        id,
                        ...(after.get(id) ?? [])
                    ])
                );
            }
        }
        return pages.flatMap((page, index) => (index ? [CONFIG.PAGE_BREAK, ...page] : page));
    },
    _readChunkSnapshot(data) {
        const pointer = data[CHROME_STORAGE_KEYS.ACTIVE_SET_KEY];
        const activeSetId = typeof pointer === 'string' && pointer ? pointer : null;
        const itemsById = new Map();
        if (!activeSetId) {
            const hasLayoutEntities = this._normalizeItems(data.quicklinksItems).some((id) =>
                this._isMissingLayoutEntity(id, itemsById)
            );
            return {
                activeSetId,
                indexKey: null,
                chunkKeys: [],
                itemsById,
                complete: !hasLayoutEntities
            };
        }
        const indexKey = this._chunkSetIndexKey(activeSetId);
        const chunkKeys = data[indexKey];
        if (
            !Array.isArray(data.quicklinksItems) ||
            !Array.isArray(chunkKeys) ||
            !chunkKeys.every((key) => {
                const chunk = data[key];
                return (
                    this._isChunkSetChunkKey(key, activeSetId) &&
                    chunk &&
                    typeof chunk === 'object' &&
                    !Array.isArray(chunk)
                );
            })
        ) {
            return { activeSetId, complete: false };
        }
        for (const key of chunkKeys) {
            for (const [id, item] of Object.entries(data[key])) {
                if (id) itemsById.set(id, item);
            }
        }
        // A complete chunk set can coexist with stale or not-yet-synced layout references.
        // Hydration skips unresolved IDs without deleting them from storage.
        return { activeSetId, indexKey, chunkKeys, itemsById, complete: true };
    },
    _readCompleteChunkSnapshot(data) {
        const snapshot = this._readChunkSnapshot(data);
        if (!snapshot.complete) throw new Error('[Store] Active quicklinks snapshot is incomplete');
        return snapshot;
    },
    _packItemMapToChunks(itemsById, setId) {
        const entries = Array.from(itemsById.entries()).filter(
            ([id]) => typeof id === 'string' && id
        );
        entries.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
        const chunkKeys = [];
        const chunksByKey = {};
        let currentIndex = 0;
        let currentKey = this._chunkSetChunkKey(setId, currentIndex);
        let current = {};
        let currentBytes = 2;
        let currentCount = 0;
        const flush = () => {
            if (currentCount === 0) return;
            chunkKeys.push(currentKey);
            chunksByKey[currentKey] = current;
            currentIndex += 1;
            currentKey = this._chunkSetChunkKey(setId, currentIndex);
            current = {};
            currentBytes = 2;
            currentCount = 0;
        };
        for (const [id, item] of entries) {
            const entryBytes =
                utf8ByteLength(JSON.stringify(id)) + 1 + utf8ByteLength(JSON.stringify(item));
            const addedBytes = entryBytes + (currentCount > 0 ? 1 : 0);
            if (currentBytes + addedBytes > CONFIG.CHUNK_MAX_BYTES && currentCount > 0) {
                flush();
            }
            const nextAddedBytes = entryBytes + (currentCount > 0 ? 1 : 0);
            current[id] = item;
            currentBytes += nextAddedBytes;
            currentCount += 1;
        }
        flush();
        return {
            indexKey: this._chunkSetIndexKey(setId),
            chunkKeys,
            chunksByKey
        };
    },
    async _readItemsByIds(ids, prefetchedSyncData = null) {
        const { itemsById } = this._readCompleteChunkSnapshot(
            prefetchedSyncData ?? (await syncStorage.get(null))
        );
        return {
            itemsById: Object.fromEntries(
                (Array.isArray(ids) ? ids : [])
                    .filter((id) => itemsById.has(id))
                    .map((id) => [id, itemsById.get(id)])
            )
        };
    },
    _isRetryableError(error) {
        if (!error) return false;
        const message = error.message || String(error);
        return (
            message === COMMIT_BASELINE_CHANGED ||
            message.includes('QUOTA_BYTES') ||
            message.includes('MAX_WRITE_OPERATIONS') ||
            message.includes('network') ||
            message.includes('timeout')
        );
    },
    _getSyncQuotaBytes() {
        const quota = Number(syncStorage?.QUOTA_BYTES);
        if (Number.isFinite(quota) && quota > 0) {
            return quota;
        }
        return CONFIG.SYNC_QUOTA_BYTES_FALLBACK;
    },
    _assertChunkPublishFits(base, staged, updates) {
        const limit = this._getSyncQuotaBytes();
        const stagingSnapshot = { ...base, ...staged };
        const peak = Math.max(
            syncBytes(stagingSnapshot),
            syncBytes({ ...stagingSnapshot, ...updates })
        );
        if (peak > limit) throw new Error(`sync quota exceeded (${peak}/${limit})`);
    },
    async _assertCommitBaselineUnchanged(base) {
        const latest = await syncStorage.get(COMMIT_BASELINE_KEYS);
        if (
            COMMIT_BASELINE_KEYS.some(
                (key) => JSON.stringify(latest[key]) !== JSON.stringify(base[key])
            )
        ) {
            throw new Error(COMMIT_BASELINE_CHANGED);
        }
    },
    async _precheckBulkAddSyncQuota({ itemsToSet, apply }) {
        if (!itemsToSet || typeof itemsToSet !== 'object' || Object.keys(itemsToSet).length === 0) {
            return { ok: true };
        }
        if (typeof apply !== 'function') {
            return { ok: true };
        }
        try {
            const base = await syncStorage.get(null);
            const chunkSnapshot = this._readCompleteChunkSnapshot(base);
            const layout = this._readStoredLayout(base, chunkSnapshot.itemsById);
            const next = apply({
                items: layout.items,
                dockPins: this._normalizeDockPins(base.quicklinksDockPins),
                tags: this._normalizeTagLibrary(base.quicklinksTags),
                itemsById: chunkSnapshot?.itemsById ?? null
            });
            const { nextItems, nextDockPins } = this._normalizeCommitItemsAndDock(next);
            const itemsMap = new Map(chunkSnapshot?.itemsById || []);
            for (const [id, value] of Object.entries(itemsToSet)) {
                if (!id || !value || typeof value !== 'object') continue;
                itemsMap.set(id, value);
            }
            const probeSetId = this._generateChunkSetId();
            const packed = this._packItemMapToChunks(itemsMap, probeSetId);
            const stagedChunkData = {
                [packed.indexKey]: packed.chunkKeys,
                ...packed.chunksByKey
            };
            const updates = {
                storageVersion: CONFIG.STORAGE_VERSION,
                quicklinksItems: this._retainUnresolvedLayoutRefs(layout, nextItems),
                quicklinksDockPins: nextDockPins,
                [CHROME_STORAGE_KEYS.STORAGE_REVISION_KEY]: this._generateStorageRevision(),
                [CHROME_STORAGE_KEYS.ACTIVE_SET_KEY]: probeSetId
            };
            this._assertChunkPublishFits(base, stagedChunkData, updates);
            return { ok: true };
        } catch (error) {
            if (error?.message?.startsWith('sync quota exceeded')) {
                return {
                    ok: false,
                    errorCode: STORE_ERROR_CODES.SYNC_QUOTA_EXCEEDED,
                    errorMessage: error.message
                };
            }
            console.warn('[Store] Sync quota precheck failed, import blocked:', error);
            return {
                ok: false,
                errorCode: STORE_ERROR_CODES.SYNC_QUOTA_PRECHECK_FAILED,
                errorMessage: 'sync quota precheck failed'
            };
        }
    },
    async _cleanupChunkKeys(keys = []) {
        // An unreferenced set can still be in flight from another device. Only retire the set
        // we just replaced or keys from our own failed attempt.
        for (const key of keys) this._obsoleteChunkKeys.add(key);
        if (this._obsoleteChunkKeys.size === 0) return;
        try {
            const pointerKey = CHROME_STORAGE_KEYS.ACTIVE_SET_KEY;
            const { [pointerKey]: activeSetId } = await syncStorage.get(pointerKey);
            for (const key of this._obsoleteChunkKeys) {
                // A backup restore can make a formerly obsolete generation active again.
                if (this._extractChunkSetId(key) === activeSetId)
                    this._obsoleteChunkKeys.delete(key);
            }
            await this._removeSyncInBatches([...this._obsoleteChunkKeys]);
            this._obsoleteChunkKeys.clear();
        } catch (error) {
            console.warn('[Store] Cleanup obsolete storage failed:', error);
        }
    },
    async _commit({
        apply,
        itemsToSet = null,
        itemIdsToRemove = null,
        includeItemsMap = false,
        _retryCount = 0
    }) {
        this._assertNotDestroyed();
        let stagedKeys = [];
        try {
            if (this._obsoleteChunkKeys.size > 0) await this._cleanupChunkKeys();
            const storageChangeVersion = this._storageChangeVersion;
            const base = await syncStorage.get(null);
            const chunkSnapshot = this._readCompleteChunkSnapshot(base);
            const layout = this._readStoredLayout(base, chunkSnapshot.itemsById);
            const hasUnresolvedLayout = layout.unresolvedIds.size > 0;
            const baseDockPins = this._normalizeDockPins(base.quicklinksDockPins);
            const baseTags = this._normalizeTagLibrary(base.quicklinksTags);
            const next = apply({
                items: layout.items,
                dockPins: baseDockPins,
                tags: baseTags,
                itemsById: includeItemsMap ? chunkSnapshot.itemsById : null,
                unresolvedLayoutIds: [...layout.unresolvedIds]
            });
            if (next === null) {
                return {
                    items: layout.items,
                    dockPins: baseDockPins,
                    tags: baseTags,
                    itemsById: chunkSnapshot.itemsById,
                    activeSetId: chunkSnapshot.activeSetId,
                    storageChangeVersion
                };
            }
            const { nextItems, nextDockPins } = this._normalizeCommitItemsAndDock(next);
            const nextTags = this._normalizeTagLibrary(next?.tags ?? baseTags);
            const tagsChanged = !this._arraysEqual(baseTags, nextTags);
            const revision = this._generateStorageRevision();
            this._lastLocalStorageRevision = revision;
            const idsToRemove = Array.isArray(itemIdsToRemove)
                ? itemIdsToRemove.filter(Boolean)
                : [];
            const updates = {
                storageVersion: CONFIG.STORAGE_VERSION,
                quicklinksItems: this._retainUnresolvedLayoutRefs(layout, nextItems, idsToRemove),
                quicklinksDockPins: nextDockPins,
                [CHROME_STORAGE_KEYS.STORAGE_REVISION_KEY]: revision
            };
            if (tagsChanged) {
                updates.quicklinksTags = nextTags;
            }
            const itemUpdates = next.itemsToSet ?? itemsToSet;
            const hasItemsToSet = Boolean(
                itemUpdates &&
                typeof itemUpdates === 'object' &&
                Object.keys(itemUpdates).length > 0
            );
            const hasItemChanges = hasItemsToSet || idsToRemove.length > 0;
            const assertCompleteLayout = (map) => {
                if (nextItems.some((id) => this._isMissingLayoutEntity(id, map))) {
                    throw new Error(
                        '[Store] Cannot publish a layout with missing quicklink entities'
                    );
                }
            };
            if (hasItemsToSet) {
                for (const [key, value] of Object.entries(itemUpdates)) {
                    if (!value || typeof value !== 'object') continue;
                    const size = this._estimateSize({ [key]: value });
                    if (size > CONFIG.QUOTA_BYTES_PER_ITEM) {
                        console.warn(
                            `[Store] Item ${key} exceeds quota (${size} > ${CONFIG.QUOTA_BYTES_PER_ITEM})`
                        );
                    }
                }
            }
            if (!hasItemChanges) {
                assertCompleteLayout(chunkSnapshot.itemsById);
                if (hasUnresolvedLayout) await this._assertCommitBaselineUnchanged(base);
                await syncStorage.set(updates);
                return {
                    items: nextItems,
                    dockPins: nextDockPins,
                    tags: nextTags,
                    itemsById:
                        includeItemsMap || chunkSnapshot.activeSetId !== this._lastLoadedActiveSetId
                            ? chunkSnapshot.itemsById
                            : null,
                    activeSetId: chunkSnapshot.activeSetId,
                    storageChangeVersion
                };
            }
            const {
                indexKey: baseIndexKey,
                chunkKeys: baseChunkKeys,
                itemsById: baseChunkItems
            } = chunkSnapshot;
            const itemsMap = new Map(baseChunkItems);
            for (const id of idsToRemove) {
                itemsMap.delete(id);
            }
            if (hasItemsToSet) {
                for (const [id, value] of Object.entries(itemUpdates)) {
                    if (!id || !value || typeof value !== 'object') continue;
                    itemsMap.set(id, value);
                }
            }
            assertCompleteLayout(itemsMap);
            const nextSetId = this._generateChunkSetId();
            const packed = this._packItemMapToChunks(itemsMap, nextSetId);
            const stagedChunkData = {
                [packed.indexKey]: packed.chunkKeys,
                ...packed.chunksByKey
            };
            const published = {
                ...updates,
                [CHROME_STORAGE_KEYS.ACTIVE_SET_KEY]: nextSetId
            };
            this._assertChunkPublishFits(base, stagedChunkData, published);
            stagedKeys = Object.keys(stagedChunkData);
            await setStorageInChunks('sync', stagedChunkData);
            // A missing reference can be a remote generation that arrived while staging.
            if (hasUnresolvedLayout) await this._assertCommitBaselineUnchanged(base);
            await syncStorage.set(published);
            stagedKeys = [];
            await this._cleanupChunkKeys(baseIndexKey ? [baseIndexKey, ...baseChunkKeys] : []);
            return {
                items: nextItems,
                dockPins: nextDockPins,
                tags: nextTags,
                itemsById: itemsMap,
                activeSetId: nextSetId,
                storageChangeVersion
            };
        } catch (error) {
            if (stagedKeys.length > 0) await this._cleanupChunkKeys(stagedKeys);
            if (_retryCount < CONFIG.MAX_COMMIT_RETRIES && this._isRetryableError(error)) {
                console.warn(
                    `[Store] Commit failed, retrying (${_retryCount + 1}/${CONFIG.MAX_COMMIT_RETRIES}):`,
                    error
                );
                await new Promise((r) =>
                    setTimeout(r, CONFIG.COMMIT_RETRY_DELAY * (_retryCount + 1))
                );
                return this._commit({
                    apply,
                    itemsToSet,
                    itemIdsToRemove,
                    includeItemsMap,
                    _retryCount: _retryCount + 1
                });
            }
            throw error;
        }
    },
    _isOwnRevision(changes) {
        return (
            changes[CHROME_STORAGE_KEYS.STORAGE_REVISION_KEY]?.newValue &&
            changes[CHROME_STORAGE_KEYS.STORAGE_REVISION_KEY].newValue ===
                this._lastLocalStorageRevision
        );
    },
    async _initializeLatestSchema() {
        const revision = this._generateStorageRevision();
        this._lastLocalStorageRevision = revision;
        const defaultItems = [PHOTOS_ITEM_ID, SETTINGS_ITEM_ID];
        const setId = this._generateChunkSetId();
        const indexKey = this._chunkSetIndexKey(setId);
        await syncStorage.set({
            storageVersion: CONFIG.STORAGE_VERSION,
            quicklinksItems: defaultItems,
            quicklinksDockPins: [],
            quicklinksTags: [],
            [CHROME_STORAGE_KEYS.STORAGE_REVISION_KEY]: revision,
            [CHROME_STORAGE_KEYS.ACTIVE_SET_KEY]: setId,
            [indexKey]: []
        });
        this._lastLoadedActiveSetId = setId;
        return {
            quicklinksItems: defaultItems,
            quicklinksDockPins: [],
            quicklinksTags: []
        };
    }
};
