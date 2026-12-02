import { browserServices } from '../../platform/browser-services.js';
import {
    SYNC_DOC_KEYS,
    SYNC_SHARDS,
    applyLegacySyncPatch,
    getDefaultSyncDocs,
    getQuicklinksEntityShardKey,
    stableShardIndex
} from '../../platform/storage-model.js';
import { assertSyncBudget } from '../../platform/sync-budget.js';
import { PHOTOS_ITEM_ID, SETTINGS_ITEM_ID, STORE_ERROR_CODES } from './store-schema.js';

const syncStorage = browserServices.storage.sync;
const rawSyncStorage = browserServices.api.storage?.sync;

// Safari stores link entities in hashed entity shards next to the sharded settings documents.
export const SAFARI_PERSISTENCE = {
    _isItemDataChangeKey(key) {
        return key.startsWith(SYNC_DOC_KEYS.quicklinksEntitiesPrefix);
    },
    _isOwnRevision() {
        return false;
    },
    async _readAllItemsMap() {
        const defaults = Object.fromEntries(
            Array.from({ length: SYNC_SHARDS.quicklinksEntities }, (_, index) => [
                getQuicklinksEntityShardKey(index),
                {}
            ])
        );
        const raw = await rawSyncStorage.get(defaults);
        const itemsById = new Map();
        for (let index = 0; index < SYNC_SHARDS.quicklinksEntities; index++) {
            const shard = raw?.[getQuicklinksEntityShardKey(index)];
            if (!shard || typeof shard !== 'object') continue;
            for (const [id, item] of Object.entries(shard)) {
                if (typeof id === 'string' && id) {
                    itemsById.set(id, item);
                }
            }
        }
        return { itemsById };
    },
    async _readItemsByIds(ids) {
        const idsToRead = Array.isArray(ids) ? ids.filter(Boolean) : [];
        const itemsById = {};
        const shardRequests = new Map();
        for (const id of idsToRead) {
            const shardIndex = stableShardIndex(id, SYNC_SHARDS.quicklinksEntities);
            const shardKey = getQuicklinksEntityShardKey(shardIndex);
            if (!shardRequests.has(shardKey)) {
                shardRequests.set(shardKey, []);
            }
            shardRequests.get(shardKey).push(id);
        }
        const shardDefaults = Object.fromEntries(
            Array.from(shardRequests.keys()).map((key) => [key, {}])
        );
        const shards = shardRequests.size > 0 ? await rawSyncStorage.get(shardDefaults) : {};
        for (const [shardKey, requestedIds] of shardRequests.entries()) {
            const shard = shards?.[shardKey];
            if (!shard || typeof shard !== 'object') continue;
            for (const id of requestedIds) {
                if (Object.prototype.hasOwnProperty.call(shard, id)) {
                    itemsById[id] = shard[id];
                }
            }
        }
        return { itemsById };
    },
    async _buildRawSyncUpdates({
        nextItems,
        nextDockPins,
        nextTags,
        itemsMap,
        settingsPatch = null
    }) {
        const defaults = getDefaultSyncDocs();
        const currentDocs = await rawSyncStorage.get({
            [SYNC_DOC_KEYS.appSettings]: defaults[SYNC_DOC_KEYS.appSettings],
            [SYNC_DOC_KEYS.cloudConfig]: defaults[SYNC_DOC_KEYS.cloudConfig],
            [SYNC_DOC_KEYS.quicklinksLayout]: defaults[SYNC_DOC_KEYS.quicklinksLayout]
        });
        const legacyPatch = {
            quicklinksItems: nextItems,
            quicklinksDockPins: nextDockPins,
            quicklinksTags: nextTags,
            ...(settingsPatch || {})
        };
        const nextDocs = applyLegacySyncPatch(currentDocs, legacyPatch);
        const updates = {
            [SYNC_DOC_KEYS.appSettings]: nextDocs[SYNC_DOC_KEYS.appSettings],
            [SYNC_DOC_KEYS.cloudConfig]: nextDocs[SYNC_DOC_KEYS.cloudConfig],
            [SYNC_DOC_KEYS.quicklinksLayout]: nextDocs[SYNC_DOC_KEYS.quicklinksLayout]
        };
        if (itemsMap instanceof Map) {
            for (let index = 0; index < SYNC_SHARDS.quicklinksEntities; index++) {
                const shard = {};
                for (const [id, item] of itemsMap.entries()) {
                    if (stableShardIndex(id, SYNC_SHARDS.quicklinksEntities) === index) {
                        shard[id] = item;
                    }
                }
                updates[getQuicklinksEntityShardKey(index)] = shard;
            }
        }
        return updates;
    },
    async _precheckBulkAddSyncQuota({ itemsToSet, apply }) {
        if (!itemsToSet || typeof itemsToSet !== 'object' || Object.keys(itemsToSet).length === 0) {
            return { ok: true };
        }
        if (typeof apply !== 'function') {
            return { ok: true };
        }
        try {
            const base = await syncStorage.get({
                quicklinksItems: [],
                quicklinksDockPins: [],
                quicklinksTags: []
            });
            const snapshot = await this._readAllItemsMap();
            const next = apply({
                items: this._normalizeItems(base.quicklinksItems),
                dockPins: this._normalizeDockPins(base.quicklinksDockPins),
                tags: this._normalizeTagLibrary(base.quicklinksTags),
                itemsById: snapshot?.itemsById ?? null
            });
            const { nextItems, nextDockPins } = this._normalizeCommitItemsAndDock(next);
            const itemsMap = new Map(snapshot?.itemsById || []);
            for (const [id, value] of Object.entries(itemsToSet)) {
                if (!id || !value || typeof value !== 'object') continue;
                itemsMap.set(id, value);
            }
            const rawUpdates = await this._buildRawSyncUpdates({
                nextItems,
                nextDockPins,
                nextTags: this._normalizeTagLibrary(next?.tags ?? base.quicklinksTags),
                itemsMap
            });
            await assertSyncBudget(rawSyncStorage, rawUpdates);
            return { ok: true };
        } catch (error) {
            const message = error?.message || 'sync quota precheck failed';
            const normalized = String(message).toLowerCase();
            const isQuota = normalized.includes('quota') || normalized.includes('quota_bytes');
            return {
                ok: false,
                errorCode: isQuota
                    ? STORE_ERROR_CODES.SYNC_QUOTA_EXCEEDED
                    : STORE_ERROR_CODES.SYNC_QUOTA_PRECHECK_FAILED,
                errorMessage: isQuota ? message : `sync quota precheck failed: ${message}`
            };
        }
    },
    async _commit({ apply, itemsToSet = null, itemIdsToRemove = null, includeItemsMap = false }) {
        this._assertNotDestroyed();
        const base = await syncStorage.get({
            quicklinksItems: [],
            quicklinksDockPins: [],
            quicklinksTags: []
        });
        const baseItems = this._normalizeItems(base.quicklinksItems);
        const baseDockPins = this._normalizeDockPins(base.quicklinksDockPins);
        const baseTags = this._normalizeTagLibrary(base.quicklinksTags);
        const itemSnapshot =
            includeItemsMap || itemsToSet || itemIdsToRemove ? await this._readAllItemsMap() : null;
        const next = apply({
            items: baseItems,
            dockPins: baseDockPins,
            tags: baseTags,
            itemsById: itemSnapshot?.itemsById ?? null
        });
        const { nextItems, nextDockPins } = this._normalizeCommitItemsAndDock(next);
        const nextTags = this._normalizeTagLibrary(next?.tags ?? baseTags);
        const idsToRemove = Array.isArray(itemIdsToRemove) ? itemIdsToRemove.filter(Boolean) : [];
        const hasItemsToSet = Boolean(
            itemsToSet && typeof itemsToSet === 'object' && Object.keys(itemsToSet).length > 0
        );
        const hasItemChanges = hasItemsToSet || idsToRemove.length > 0;

        const itemsMap = new Map(itemSnapshot?.itemsById || []);
        for (const id of idsToRemove) {
            itemsMap.delete(id);
        }
        if (hasItemsToSet) {
            for (const [id, value] of Object.entries(itemsToSet)) {
                if (!id || !value || typeof value !== 'object') continue;
                itemsMap.set(id, value);
            }
        }

        const rawUpdates = await this._buildRawSyncUpdates({
            nextItems,
            nextDockPins,
            nextTags,
            itemsMap: hasItemChanges ? itemsMap : null
        });
        await assertSyncBudget(rawSyncStorage, rawUpdates);
        await rawSyncStorage.set(rawUpdates);
        return { items: nextItems, dockPins: nextDockPins, tags: nextTags };
    },
    async _initializeLatestSchema() {
        const defaultItems = [PHOTOS_ITEM_ID, SETTINGS_ITEM_ID];
        await syncStorage.set({
            quicklinksItems: defaultItems,
            quicklinksDockPins: [],
            quicklinksTags: []
        });
        return {
            quicklinksItems: defaultItems,
            quicklinksDockPins: [],
            quicklinksTags: []
        };
    }
};
