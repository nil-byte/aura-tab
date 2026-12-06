import { browserServices, enqueueSafariSyncWrite } from '../../platform/browser-services.js';
import {
    SYNC_DOC_KEYS,
    SYNC_SHARDS,
    applyLegacySyncPatch,
    buildVirtualSyncSnapshot,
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
    async _readCommitSnapshot() {
        const request = {
            [SYNC_DOC_KEYS.quicklinksLayout]: getDefaultSyncDocs()[SYNC_DOC_KEYS.quicklinksLayout]
        };
        for (let index = 0; index < SYNC_SHARDS.quicklinksEntities; index++) {
            request[getQuicklinksEntityShardKey(index)] = {};
        }
        // Fold mutations against a fresh layout + entities read, never the facade's read cache.
        const raw = await rawSyncStorage.get(request);
        return {
            raw,
            base: buildVirtualSyncSnapshot(raw),
            itemsById: this._readItemsMapFromSync(raw)
        };
    },
    _readItemsMapFromSync(raw) {
        const itemsById = new Map();
        for (let index = 0; index < SYNC_SHARDS.quicklinksEntities; index++) {
            const shard = raw[getQuicklinksEntityShardKey(index)];
            for (const [id, item] of Object.entries(shard || {})) {
                if (id) itemsById.set(id, item);
            }
        }
        return itemsById;
    },
    async _readItemsByIds(ids, prefetchedSyncData = null) {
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
        const shardKeys = Array.from(shardRequests.keys());
        const shardDefaults = Object.fromEntries(shardKeys.map((key) => [key, {}]));
        const shards =
            prefetchedSyncData ?? (shardKeys.length ? await rawSyncStorage.get(shardDefaults) : {});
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
    async _prepareCommit({ apply, itemsToSet, itemIdsToRemove, includeItemsMap }) {
        const { raw, base, itemsById } = await this._readCommitSnapshot();
        const baseTags = this._normalizeTagLibrary(base.quicklinksTags);
        const next = apply({
            items: this._normalizeItems(base.quicklinksItems),
            dockPins: this._normalizeDockPins(base.quicklinksDockPins),
            tags: baseTags,
            itemsById: includeItemsMap ? itemsById : null
        });
        const { nextItems, nextDockPins } = this._normalizeCommitItemsAndDock(next);
        const nextTags = this._normalizeTagLibrary(next?.tags ?? baseTags);
        const layoutKey = SYNC_DOC_KEYS.quicklinksLayout;
        const nextDocs = applyLegacySyncPatch(raw, {
            quicklinksItems: nextItems,
            quicklinksDockPins: nextDockPins,
            quicklinksTags: nextTags
        });
        const updates = {};
        if (JSON.stringify(nextDocs[layoutKey]) !== JSON.stringify(raw[layoutKey])) {
            updates[layoutKey] = nextDocs[layoutKey];
        }

        const getDirtyShard = (id) => {
            const key = getQuicklinksEntityShardKey(
                stableShardIndex(id, SYNC_SHARDS.quicklinksEntities)
            );
            return (updates[key] ??= { ...raw[key] });
        };
        for (const id of Array.isArray(itemIdsToRemove) ? itemIdsToRemove : []) {
            if (!id) continue;
            delete getDirtyShard(id)[id];
            itemsById.delete(id);
        }
        for (const [id, item] of Object.entries(next.itemsToSet ?? itemsToSet ?? {})) {
            if (!id || !item || typeof item !== 'object') continue;
            getDirtyShard(id)[id] = item;
            itemsById.set(id, item);
        }

        return {
            updates,
            state: { items: nextItems, dockPins: nextDockPins, tags: nextTags, itemsById }
        };
    },
    async _precheckBulkAddSyncQuota({ itemsToSet, apply }) {
        if (!itemsToSet || typeof itemsToSet !== 'object' || Object.keys(itemsToSet).length === 0) {
            return { ok: true };
        }
        if (typeof apply !== 'function') return { ok: true };
        try {
            const { updates } = await this._prepareCommit({
                apply,
                itemsToSet,
                includeItemsMap: true
            });
            await assertSyncBudget(rawSyncStorage, updates);
            return { ok: true };
        } catch (error) {
            const message = error?.message || 'sync quota precheck failed';
            const isQuota = String(message).toLowerCase().includes('quota');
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
        // Settings and link operations replace fields in the same Safari layout document.
        return enqueueSafariSyncWrite(async () => {
            this._assertNotDestroyed();
            const storageChangeVersion = this._storageChangeVersion;
            const { updates, state } = await this._prepareCommit({
                apply,
                itemsToSet,
                itemIdsToRemove,
                includeItemsMap
            });
            if (Object.keys(updates).length > 0) {
                await assertSyncBudget(rawSyncStorage, updates);
                await rawSyncStorage.set(updates);
            }
            return { ...state, storageChangeVersion };
        });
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
