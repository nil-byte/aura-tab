import { browserServices } from '../../platform/browser-services.js';
import { setStorageInChunks } from '../../shared/storage.js';
import { CONFIG, PHOTOS_ITEM_ID, SETTINGS_ITEM_ID, STORE_ERROR_CODES } from './store-schema.js';

const syncStorage = browserServices.storage.sync;

const CHROME_STORAGE_KEYS = Object.freeze({
    STORAGE_REVISION_KEY: 'quicklinksRevision',
    ACTIVE_SET_KEY: 'quicklinksActiveSet',
    CHUNK_SET_PREFIX: 'quicklinksChunkSet_'
});

// Chrome stores link entities in immutable chunk sets (quicklinksActiveSet / quicklinksChunkSet_*).
export const CHROME_PERSISTENCE = {
    _isItemDataChangeKey(key) {
        // Chunk sets are immutable staging data. A new snapshot becomes visible
        // only when ACTIVE_SET_KEY changes; reacting to individual chunk writes
        // can reload the previous active set in the middle of our own commit.
        return key.startsWith(CONFIG.LINK_PREFIX) || key === CHROME_STORAGE_KEYS.ACTIVE_SET_KEY;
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
    async _getActiveChunkSetMeta() {
        const activeData = await syncStorage.get({
            [CHROME_STORAGE_KEYS.ACTIVE_SET_KEY]: null
        });
        const activeSetId =
            typeof activeData?.[CHROME_STORAGE_KEYS.ACTIVE_SET_KEY] === 'string'
                ? activeData[CHROME_STORAGE_KEYS.ACTIVE_SET_KEY]
                : null;
        if (!activeSetId) {
            return {
                activeSetId: null,
                indexKey: null,
                chunkKeys: []
            };
        }
        const indexKey = this._chunkSetIndexKey(activeSetId);
        const indexData = await syncStorage.get({ [indexKey]: [] });
        const rawChunkKeys = Array.isArray(indexData?.[indexKey]) ? indexData[indexKey] : [];
        const chunkKeys = rawChunkKeys.filter((key) => this._isChunkSetChunkKey(key, activeSetId));
        return { activeSetId, indexKey, chunkKeys };
    },
    async _removeSyncInBatches(keys, batchSize = 200) {
        if (!Array.isArray(keys) || keys.length === 0) return;
        const safe = keys.filter(Boolean);
        for (let i = 0; i < safe.length; i += batchSize) {
            await syncStorage.remove(safe.slice(i, i + batchSize));
        }
    },
    async _readChunkedItemsMap() {
        const meta = await this._getActiveChunkSetMeta();
        if (meta.chunkKeys.length === 0) {
            return {
                activeSetId: meta.activeSetId,
                indexKey: meta.indexKey,
                chunkKeys: [],
                chunksByKey: {},
                itemsById: new Map()
            };
        }
        const defaultsForChunks = Object.fromEntries(meta.chunkKeys.map((key) => [key, {}]));
        const rawChunks = await syncStorage.get(defaultsForChunks);
        const chunksByKey = {};
        const itemsById = new Map();
        for (const key of meta.chunkKeys) {
            const obj = rawChunks?.[key];
            const safeObj = obj && typeof obj === 'object' ? obj : {};
            chunksByKey[key] = safeObj;
            for (const [id, item] of Object.entries(safeObj)) {
                if (typeof id === 'string' && id) {
                    itemsById.set(id, item);
                }
            }
        }
        return { ...meta, chunksByKey, itemsById };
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
        const flush = () => {
            if (Object.keys(current).length === 0) return;
            chunkKeys.push(currentKey);
            chunksByKey[currentKey] = current;
            currentIndex += 1;
            currentKey = this._chunkSetChunkKey(setId, currentIndex);
            current = {};
        };
        for (const [id, item] of entries) {
            const candidate = { ...current, [id]: item };
            const size = this._estimateSize(candidate);
            if (size > CONFIG.CHUNK_MAX_BYTES && Object.keys(current).length > 0) {
                flush();
            }
            current[id] = item;
        }
        flush();
        return {
            indexKey: this._chunkSetIndexKey(setId),
            chunkKeys,
            chunksByKey
        };
    },
    async _readItemsByIds(ids) {
        const idsToRead = Array.isArray(ids) ? ids.filter(Boolean) : [];
        const itemsById = {};
        const { chunkKeys } = await this._getActiveChunkSetMeta();
        if (chunkKeys.length > 0) {
            const defaultsForChunks = Object.fromEntries(chunkKeys.map((key) => [key, {}]));
            const chunks = await syncStorage.get(defaultsForChunks);
            for (const key of chunkKeys) {
                const obj = chunks?.[key];
                if (!obj || typeof obj !== 'object') continue;
                for (const id of idsToRead) {
                    if (typeof itemsById[id] !== 'undefined') continue;
                    if (Object.prototype.hasOwnProperty.call(obj, id)) {
                        itemsById[id] = obj[id];
                    }
                }
            }
        }
        return { itemsById };
    },
    _isRetryableError(error) {
        if (!error) return false;
        const message = error.message || String(error);
        return (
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
    async _precheckBulkAddSyncQuota({ itemsToSet, apply }) {
        if (!itemsToSet || typeof itemsToSet !== 'object' || Object.keys(itemsToSet).length === 0) {
            return { ok: true };
        }
        if (typeof apply !== 'function') {
            return { ok: true };
        }
        try {
            const quotaBytes = this._getSyncQuotaBytes();
            if (!Number.isFinite(quotaBytes) || quotaBytes <= 0) {
                return { ok: true };
            }
            const currentAll = await syncStorage.get(null);
            const currentBytes = this._estimateSize(currentAll);
            if (currentBytes >= quotaBytes) {
                return {
                    ok: false,
                    errorCode: STORE_ERROR_CODES.SYNC_QUOTA_EXCEEDED,
                    errorMessage: `sync quota exceeded (${currentBytes}/${quotaBytes})`
                };
            }
            const base = await syncStorage.get({
                quicklinksItems: [],
                quicklinksDockPins: [],
                quicklinksTags: []
            });
            const chunkSnapshot = await this._readChunkedItemsMap();
            const next = apply({
                items: this._normalizeItems(base.quicklinksItems),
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
            const probeSetId = `quota_probe_${Date.now().toString(36)}`;
            const packed = this._packItemMapToChunks(itemsMap, probeSetId);
            const stagedChunkData = {
                [packed.indexKey]: packed.chunkKeys,
                ...packed.chunksByKey
            };
            const updates = {
                storageVersion: CONFIG.STORAGE_VERSION,
                quicklinksItems: nextItems,
                quicklinksDockPins: nextDockPins,
                [CHROME_STORAGE_KEYS.STORAGE_REVISION_KEY]: 'quota_probe_revision',
                [CHROME_STORAGE_KEYS.ACTIVE_SET_KEY]: probeSetId
            };
            const cleanupKeys = [];
            if (chunkSnapshot?.indexKey && chunkSnapshot.indexKey !== packed.indexKey) {
                cleanupKeys.push(chunkSnapshot.indexKey, ...(chunkSnapshot.chunkKeys || []));
            }
            const obsoleteKeys = await this._collectObsoleteStorageKeys(probeSetId, cleanupKeys);
            const projected = {
                ...currentAll,
                ...stagedChunkData,
                ...updates
            };
            for (const key of obsoleteKeys) {
                delete projected[key];
            }
            const projectedBytes = this._estimateSize(projected);
            if (projectedBytes > quotaBytes) {
                return {
                    ok: false,
                    errorCode: STORE_ERROR_CODES.SYNC_QUOTA_EXCEEDED,
                    errorMessage: `sync quota exceeded (${projectedBytes}/${quotaBytes})`
                };
            }
            return { ok: true };
        } catch (error) {
            console.warn('[Store] Sync quota precheck failed, import blocked:', error);
            return {
                ok: false,
                errorCode: STORE_ERROR_CODES.SYNC_QUOTA_PRECHECK_FAILED,
                errorMessage: 'sync quota precheck failed'
            };
        }
    },
    async _collectObsoleteStorageKeys(activeSetId, extraKeys = []) {
        const all = await syncStorage.get(null);
        const obsolete = new Set(extraKeys.filter(Boolean));
        for (const key of Object.keys(all)) {
            const setId = this._extractChunkSetId(key);
            if (setId && setId !== activeSetId) {
                obsolete.add(key);
            }
        }
        if (!activeSetId) {
            return Array.from(obsolete);
        }
        return Array.from(obsolete).filter((key) => {
            if (key === this._chunkSetIndexKey(activeSetId)) return false;
            if (this._isChunkSetChunkKey(key, activeSetId)) return false;
            return true;
        });
    },
    async _cleanupObsoleteStorage(activeSetId, extraKeys = []) {
        try {
            const keys = await this._collectObsoleteStorageKeys(activeSetId, extraKeys);
            await this._removeSyncInBatches(keys);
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
        try {
            const base = await syncStorage.get({
                quicklinksItems: [],
                quicklinksDockPins: [],
                quicklinksTags: [],
                [CHROME_STORAGE_KEYS.STORAGE_REVISION_KEY]: null,
                [CHROME_STORAGE_KEYS.ACTIVE_SET_KEY]: null
            });
            const baseItems = this._normalizeItems(base.quicklinksItems);
            const baseDockPins = this._normalizeDockPins(base.quicklinksDockPins);
            const baseTags = this._normalizeTagLibrary(base.quicklinksTags);
            const chunkSnapshot = includeItemsMap ? await this._readChunkedItemsMap() : null;
            const next = apply({
                items: baseItems,
                dockPins: baseDockPins,
                tags: baseTags,
                itemsById: chunkSnapshot?.itemsById ?? null
            });
            const { nextItems, nextDockPins } = this._normalizeCommitItemsAndDock(next);
            const nextTags = this._normalizeTagLibrary(next?.tags ?? baseTags);
            const tagsChanged = !this._arraysEqual(baseTags, nextTags);
            const revision = this._generateStorageRevision();
            this._lastLocalStorageRevision = revision;
            const updates = {
                storageVersion: CONFIG.STORAGE_VERSION,
                quicklinksItems: nextItems,
                quicklinksDockPins: nextDockPins,
                [CHROME_STORAGE_KEYS.STORAGE_REVISION_KEY]: revision
            };
            if (tagsChanged) {
                updates.quicklinksTags = nextTags;
            }
            const idsToRemove = Array.isArray(itemIdsToRemove)
                ? itemIdsToRemove.filter(Boolean)
                : [];
            const hasItemsToSet = Boolean(
                itemsToSet && typeof itemsToSet === 'object' && Object.keys(itemsToSet).length > 0
            );
            const hasItemChanges = hasItemsToSet || idsToRemove.length > 0;
            if (hasItemsToSet) {
                for (const [key, value] of Object.entries(itemsToSet)) {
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
                await syncStorage.set(updates);
                return { items: nextItems, dockPins: nextDockPins, tags: nextTags };
            }
            const {
                indexKey: baseIndexKey,
                chunkKeys: baseChunkKeys,
                itemsById: baseChunkItems
            } = chunkSnapshot ?? (await this._readChunkedItemsMap());
            const itemsMap = new Map(baseChunkItems);
            for (const id of idsToRemove) {
                itemsMap.delete(id);
            }
            if (hasItemsToSet) {
                for (const [id, value] of Object.entries(itemsToSet)) {
                    if (!id || !value || typeof value !== 'object') continue;
                    itemsMap.set(id, value);
                }
            }
            const nextSetId = this._generateChunkSetId();
            const packed = this._packItemMapToChunks(itemsMap, nextSetId);
            const stagedChunkData = {
                [packed.indexKey]: packed.chunkKeys,
                ...packed.chunksByKey
            };
            if (Object.keys(stagedChunkData).length > 0) {
                await setStorageInChunks('sync', stagedChunkData);
            }
            await syncStorage.set({
                ...updates,
                [CHROME_STORAGE_KEYS.ACTIVE_SET_KEY]: nextSetId
            });
            const cleanupKeys = [];
            if (baseIndexKey && baseIndexKey !== packed.indexKey) {
                cleanupKeys.push(baseIndexKey, ...baseChunkKeys);
            }
            await this._cleanupObsoleteStorage(nextSetId, cleanupKeys);
            return { items: nextItems, dockPins: nextDockPins, tags: nextTags };
        } catch (error) {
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
        await this._cleanupObsoleteStorage(setId);
        return {
            quicklinksItems: defaultItems,
            quicklinksDockPins: [],
            quicklinksTags: []
        };
    }
};
