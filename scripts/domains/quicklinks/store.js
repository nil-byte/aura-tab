import { t } from '../../platform/i18n.js';
import { browserServices } from '../../platform/browser-services.js';
import { withQuicklinksWrite } from '../../shared/storage-write-lock.js';
import { normalizeIconAppearance } from './icon-appearance.js';
import {
    ALLOWED_URL_PROTOCOLS,
    CONFIG,
    DANGEROUS_PROTOCOLS,
    PHOTOS_ITEM_ID,
    QUICKLINKS_BOUNDS,
    QUICKLINKS_STORE_DEFAULTS,
    QUICKLINKS_SYNC_DEFAULTS,
    QUICKLINKS_SYNC_KEYS,
    SETTINGS_ITEM_ID,
    STORE_ERROR_CODES,
    SYSTEM_ITEM_IDS,
    clampLaunchpadGridColumns,
    clampLaunchpadGridRows,
    clampQuicklinksDockCount,
    clampQuicklinksMagnifyScale,
    dedupeStoreEntries,
    isConcreteStoreEntry,
    normalizeQuicklinksDockPosition,
    normalizeQuicklinksStyle,
    normalizeStoreEntries,
    normalizeStoreStructure
} from './store-schema.js';
import { STORE_DOCK_METHODS } from './store-dock.js';
import { STORE_FOLDER_METHODS } from './store-folders.js';
import { STORE_PERSISTENCE } from './store-persistence.js';

export {
    QUICKLINKS_SYNC_KEYS,
    QUICKLINKS_BOUNDS,
    QUICKLINKS_SYNC_DEFAULTS,
    normalizeQuicklinksStyle,
    clampQuicklinksMagnifyScale,
    normalizeQuicklinksDockPosition,
    isConcreteStoreEntry,
    normalizeStoreEntries,
    normalizeStoreStructure,
    dedupeStoreEntries
};

const syncStorage = browserServices.storage.sync;
const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

class Store {
    constructor() {
        Object.defineProperty(this, 'CONFIG', {
            value: CONFIG,
            enumerable: true,
            configurable: false,
            writable: false
        });
        this._items = [];
        this._pageSizeHint = CONFIG.DEFAULT_ITEMS_PER_PAGE;
        this._itemsCache = new Map();
        this._pagesCache = [[]];
        this.dockPins = [];
        this.tags = [];
        this.settings = {
            ...QUICKLINKS_STORE_DEFAULTS
        };
        this._listeners = new Set();
        this._writeQueue = Promise.resolve();
        this._reloadQueue = Promise.resolve();
        this._storageChangeHandler = null;
        this._lastLocalStorageRevision = null;
        this._lastLoadedActiveSetId = null;
        this._announcedActiveSetId = null;
        this._pendingActiveSetId = null;
        this._awaitingChunkSnapshot = false;
        this._obsoleteChunkKeys = new Set();
        this._storageChangeVersion = 0;
        this._committedViewVersion = 0;
        this._dockPinsChangeVersion = 0;
        this._tagsChangeVersion = 0;
        this._dockCleanupScheduled = false;
        this._pendingDockCleanup = null;
        this._destroyed = false;
    }
    _dedupeTagsRaw(raw, maxCount) {
        if (!Array.isArray(raw)) return [];
        const out = [];
        const seenLower = new Set();
        for (const tag of raw) {
            const normalized = this._normalizeTag(tag);
            if (!normalized) continue;
            const key = normalized.toLowerCase();
            if (seenLower.has(key)) continue;
            seenLower.add(key);
            out.push(normalized);
            if (out.length >= maxCount) break;
        }
        return out;
    }
    _normalizeTagLibrary(raw) {
        return this._dedupeTagsRaw(raw, CONFIG.MAX_TOTAL_TAGS).sort((a, b) => a.localeCompare(b));
    }
    get pages() {
        return this._pagesCache;
    }
    set pages(value) {
        this._pagesCache = value;
    }
    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        if (this._storageChangeHandler) {
            browserServices.storage.removeChangeListener(this._storageChangeHandler);
            this._storageChangeHandler = null;
        }
        this._listeners.clear();
        this._writeQueue = Promise.resolve();
        this._reloadQueue = Promise.resolve();
    }
    _assertNotDestroyed() {
        if (this._destroyed) {
            throw new Error('[Store] Instance has been destroyed');
        }
    }
    async _withCrossTabLock(task) {
        this._assertNotDestroyed();
        return withQuicklinksWrite(async () => {
            this._assertNotDestroyed();
            return task();
        });
    }
    _enqueueWrite(task) {
        this._assertNotDestroyed();
        const run = async () => {
            if (this._destroyed) return;
            return this._withCrossTabLock(task);
        };
        this._writeQueue = this._writeQueue.then(run, run);
        return this._writeQueue;
    }
    _normalizePagesIds(raw) {
        if (!Array.isArray(raw)) return [[]];
        const pages = raw.filter(Array.isArray).map((page) => page.filter(Boolean));
        return pages.length === 0 ? [[]] : pages;
    }
    _normalizeDockPins(raw) {
        return Array.isArray(raw) ? raw.filter((x) => typeof x === 'string' && x) : [];
    }
    _isSystemItemId(id) {
        return typeof id === 'string' && SYSTEM_ITEM_IDS.has(id);
    }
    _dedupeIdsPreserveOrder(ids) {
        const seen = new Set();
        const out = [];
        for (const id of ids) {
            if (!id || seen.has(id)) continue;
            seen.add(id);
            out.push(id);
        }
        return out;
    }
    _dedupeStoreEntriesPreserveOrder(entries) {
        return dedupeStoreEntries(entries, CONFIG.PAGE_BREAK);
    }
    _normalizeItems(raw) {
        return normalizeStoreEntries(raw, {
            pageBreak: CONFIG.PAGE_BREAK,
            linkPrefix: CONFIG.LINK_PREFIX,
            folderPrefix: CONFIG.FOLDER_PREFIX,
            isSystemItemId: (id) => this._isSystemItemId(id)
        });
    }
    _normalizeItemsStructure(items) {
        return normalizeStoreStructure(items, CONFIG.PAGE_BREAK);
    }
    getPages(pageSize = CONFIG.DEFAULT_ITEMS_PER_PAGE) {
        const safePageSize =
            Number.isFinite(Number(pageSize)) && Number(pageSize) > 0
                ? Number(pageSize)
                : CONFIG.DEFAULT_ITEMS_PER_PAGE;
        const pages = [[]];
        let currentPage = pages[0];
        for (const entry of this._items) {
            if (entry === CONFIG.PAGE_BREAK) {
                pages.push([]);
                currentPage = pages[pages.length - 1];
                continue;
            }
            if (currentPage.length >= safePageSize) {
                pages.push([]);
                currentPage = pages[pages.length - 1];
            }
            if (typeof entry === 'string') {
                const item = this._itemsCache.get(entry);
                if (item) {
                    currentPage.push(item);
                }
                continue;
            }
        }
        return pages.length > 0 ? pages : [[]];
    }
    _rebuildPagesCache() {
        this._pagesCache = this.getPages(this._pageSizeHint);
    }
    setPageSizeHint(pageSize) {
        this._assertNotDestroyed();
        const n = Number.parseInt(String(pageSize), 10);
        const safe = Number.isFinite(n) && n > 0 ? n : CONFIG.DEFAULT_ITEMS_PER_PAGE;
        if (safe === this._pageSizeHint) return;
        this._pageSizeHint = safe;
        this._rebuildPagesCache();
    }
    async _loadItemsData(itemIds, prefetchedSyncData = null) {
        const normalizedIds = this._normalizeItems(itemIds);
        const idsToLoad = normalizedIds.filter(
            (entry) =>
                typeof entry === 'string' &&
                entry !== CONFIG.PAGE_BREAK &&
                !this._isSystemItemId(entry)
        );
        if (idsToLoad.length === 0) {
            this._itemsCache.clear();
            for (const sysId of SYSTEM_ITEM_IDS) {
                this._itemsCache.set(sysId, this._getSystemItem(sysId));
            }
            const filteredItems = normalizedIds.filter((entry) => {
                if (entry === CONFIG.PAGE_BREAK) return true;
                return typeof entry === 'string' && this._itemsCache.has(entry);
            });
            this._items = this._normalizeItemsStructure(filteredItems);
            this._rebuildPagesCache();
            return;
        }
        const { itemsById } = await this._readItemsByIds(idsToLoad, prefetchedSyncData);
        this._itemsCache.clear();
        for (const sysId of SYSTEM_ITEM_IDS) {
            this._itemsCache.set(sysId, this._getSystemItem(sysId));
        }
        for (const id of idsToLoad) {
            const rawItem = itemsById[id];
            const item = this._normalizeItemData(rawItem);
            if (item) {
                this._itemsCache.set(id, item);
            }
        }
        // Second pass: load folder children not yet in cache
        const missingChildIds = this._collectMissingFolderChildIds();
        if (missingChildIds.length > 0) {
            const { itemsById: childItemsById } = await this._readItemsByIds(
                missingChildIds,
                prefetchedSyncData
            );
            for (const childId of missingChildIds) {
                const rawChild = childItemsById[childId];
                const child = this._normalizeItemData(rawChild);
                if (child) {
                    this._itemsCache.set(childId, child);
                }
            }
            // Prune invalid children references from folders
            this._pruneInvalidFolderChildren();
        }
        const filteredItems = normalizedIds.filter((entry) => {
            if (entry === CONFIG.PAGE_BREAK) return true;
            return typeof entry === 'string' && this._itemsCache.has(entry);
        });
        this._items = this._normalizeItemsStructure(filteredItems);
        this._rebuildPagesCache();
    }
    _hydrateItemsFromMap(itemIds, itemsMap) {
        const normalizedIds = this._normalizeItems(itemIds);
        this._itemsCache.clear();
        for (const sysId of SYSTEM_ITEM_IDS) {
            this._itemsCache.set(sysId, this._getSystemItem(sysId));
        }
        for (const id of normalizedIds) {
            if (id === CONFIG.PAGE_BREAK || this._isSystemItemId(id)) continue;
            const item = this._normalizeItemData(itemsMap.get(id));
            if (item) {
                this._itemsCache.set(id, item);
            }
        }
        for (const id of this._collectMissingFolderChildIds()) {
            const item = this._normalizeItemData(itemsMap.get(id));
            if (item) this._itemsCache.set(id, item);
        }
        this._pruneInvalidFolderChildren();
        const filteredItems = normalizedIds.filter((entry) => {
            if (entry === CONFIG.PAGE_BREAK) return true;
            return typeof entry === 'string' && this._itemsCache.has(entry);
        });
        this._items = this._normalizeItemsStructure(filteredItems);
        this._rebuildPagesCache();
    }
    _canReuseCachedItems(normalizedIds) {
        for (const entry of normalizedIds) {
            if (entry === CONFIG.PAGE_BREAK || typeof entry !== 'string') continue;
            if (this._isSystemItemId(entry)) {
                if (!this._itemsCache.has(entry)) return false;
                continue;
            }
            const item = this._itemsCache.get(entry);
            if (!item) return false;
            if (item.type === 'folder' && Array.isArray(item.children)) {
                for (const childId of item.children) {
                    if (!this._itemsCache.has(childId)) return false;
                }
            }
        }
        return true;
    }
    _collectMissingFolderChildIds() {
        const missing = [];
        const seen = new Set();
        for (const [, item] of this._itemsCache) {
            if (item.type !== 'folder' || !Array.isArray(item.children)) continue;
            for (const childId of item.children) {
                if (!childId || seen.has(childId)) continue;
                seen.add(childId);
                if (!this._itemsCache.has(childId)) {
                    missing.push(childId);
                }
            }
        }
        return missing;
    }
    _pruneInvalidFolderChildren() {
        for (const [, item] of this._itemsCache) {
            if (item.type !== 'folder' || !Array.isArray(item.children)) continue;
            item.children = item.children.filter((childId) => this._itemsCache.has(childId));
        }
    }
    _estimateSize(data) {
        try {
            const json = JSON.stringify(data);
            if (utf8Encoder) {
                return utf8Encoder.encode(json).byteLength;
            }
            return new Blob([json]).size;
        } catch {
            return String(data || '').length * 2;
        }
    }
    _normalizeCommitItemsAndDock(next) {
        const normalizedTyped = this._normalizeItems(next.items);
        const normalizedStructure = this._normalizeItemsStructure(normalizedTyped);
        const deduped = this._dedupeStoreEntriesPreserveOrder(normalizedStructure);
        let withSystem = this._normalizeItemsStructure(deduped);
        for (const sysId of SYSTEM_ITEM_IDS) {
            if (!withSystem.includes(sysId)) {
                withSystem = [sysId, ...withSystem];
            }
        }
        return {
            nextItems: this._normalizeItemsStructure(
                this._dedupeStoreEntriesPreserveOrder(withSystem)
            ),
            nextDockPins: this._dedupeIdsPreserveOrder(next.dockPins)
        };
    }
    _resolveBulkAddError(error) {
        const message = error?.message || String(error || '');
        const normalized = String(message).toLowerCase();
        const isQuota = normalized.includes('quota') || normalized.includes('quota_bytes');
        return {
            errorCode: isQuota
                ? STORE_ERROR_CODES.SYNC_QUOTA_EXCEEDED
                : STORE_ERROR_CODES.UNKNOWN_ERROR,
            errorMessage: message || 'bulk add failed'
        };
    }
    getTags() {
        return this.tags.slice();
    }
    _normalizeTag(tag) {
        if (!tag || typeof tag !== 'string') return '';
        return tag.trim().slice(0, CONFIG.MAX_TAG_LENGTH);
    }
    _normalizeTags(tags) {
        return this._dedupeTagsRaw(tags, CONFIG.MAX_TAGS_PER_ITEM);
    }
    _normalizeItemData(item) {
        if (!item || typeof item !== 'object') return null;
        if (!item._id) return null;
        // Folder type: distinct field set (no url/icon/tags)
        if (item.type === 'folder') {
            return this._normalizeFolderData(item);
        }
        const rawUrl = String(item.url || '').slice(0, CONFIG.MAX_URL_LENGTH);
        const safeUrl = this.getSafeUrl(rawUrl);
        const normalized = {
            _id: item._id,
            title: String(item.title || '').slice(0, CONFIG.MAX_TITLE_LENGTH),
            url: safeUrl || '',
            icon: String(item.icon || '').slice(0, CONFIG.MAX_ICON_LENGTH),
            tags: this._normalizeTags(item.tags),
            createdAt: item.createdAt || Date.now()
        };
        const iconAppearance = normalizeIconAppearance(item.iconAppearance);
        if (iconAppearance) normalized.iconAppearance = iconAppearance;
        return normalized;
    }
    _normalizeFolderData(item) {
        if (!item || !item._id) return null;
        const rawChildren = Array.isArray(item.children) ? item.children : [];
        const children = rawChildren
            .filter((id) => typeof id === 'string' && id)
            .slice(0, CONFIG.MAX_FOLDER_CHILDREN);
        return {
            _id: item._id,
            type: 'folder',
            title: String(item.title || '').slice(0, CONFIG.MAX_FOLDER_TITLE_LENGTH),
            children,
            createdAt: item.createdAt || Date.now()
        };
    }
    _isFolderId(id) {
        return typeof id === 'string' && id.startsWith(CONFIG.FOLDER_PREFIX);
    }
    getFolderForItem(itemId) {
        if (!itemId) return null;
        for (const [, item] of this._itemsCache) {
            if (
                item.type === 'folder' &&
                Array.isArray(item.children) &&
                item.children.includes(itemId)
            ) {
                return item;
            }
        }
        return null;
    }
    _generateFolderId() {
        if (globalThis.crypto?.randomUUID) {
            return `${CONFIG.FOLDER_PREFIX}${globalThis.crypto.randomUUID()}`;
        }
        const bytes = new Uint8Array(16);
        globalThis.crypto?.getRandomValues?.(bytes);
        let hex = '';
        for (const b of bytes) hex += b.toString(16).padStart(2, '0');
        return `${CONFIG.FOLDER_PREFIX}${hex || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`;
    }
    getItemsByTag(tagQuery) {
        const normalizedQuery = this._normalizeTag(tagQuery).toLowerCase();
        if (!normalizedQuery && tagQuery !== CONFIG.DEFAULT_TAG) return [];
        const allItems = this.getAllItems();
        if (tagQuery === CONFIG.DEFAULT_TAG) {
            return allItems.filter((item) => !item.tags || item.tags.length === 0);
        }
        return allItems.filter(
            (item) =>
                Array.isArray(item.tags) &&
                item.tags.some((t) => t.toLowerCase() === normalizedQuery)
        );
    }
    async _applyCommittedStateToMemory({
        items,
        dockPins,
        tags,
        itemsById = null,
        activeSetId = undefined,
        storageChangeVersion = this._storageChangeVersion
    }) {
        this._assertNotDestroyed();
        if (storageChangeVersion !== this._storageChangeVersion) {
            // A sync event overtook this commit's captured baseline. Re-read, rather than
            // replaying its returned map and restoring state that storage already replaced.
            await this._reloadDataFromStorage();
            return;
        }
        this._committedViewVersion += 1;
        this.dockPins = Array.isArray(dockPins) ? dockPins : [];
        if (Array.isArray(tags)) {
            this.tags = this._normalizeTagLibrary(tags);
        }
        if (itemsById instanceof Map) {
            this._hydrateItemsFromMap(items, itemsById);
            if (typeof activeSetId !== 'undefined') {
                this._lastLoadedActiveSetId = activeSetId;
            }
            return;
        }
        if (
            itemsById === null &&
            (typeof activeSetId === 'undefined' || activeSetId === this._lastLoadedActiveSetId)
        ) {
            const normalizedIds = this._normalizeItems(items);
            if (this._canReuseCachedItems(normalizedIds)) {
                this._items = this._normalizeItemsStructure(normalizedIds);
                this._rebuildPagesCache();
                return;
            }
        }
        await this._loadItemsData(items);
    }
    subscribe(callback) {
        this._assertNotDestroyed();
        if (typeof callback !== 'function') {
            throw new Error('[Store] subscribe requires a function callback');
        }
        this._listeners.add(callback);
        return () => {
            this._listeners.delete(callback);
        };
    }
    _notify(event, data) {
        if (this._destroyed) return;
        for (const cb of this._listeners) {
            cb(event, data);
        }
    }
    async init() {
        this._assertNotDestroyed();
        await this.loadSettings();
        // Subscribe before the first snapshot so late storage chunks cannot be missed.
        const initialLoad = this.loadData();
        this._reloadQueue = initialLoad;
        this._initStorageListener();
        if ((await initialLoad) === false) return;
        await this._ensureSystemItemsPersisted();
        const dockLimit = this._getDockLimit();
        if (
            (!Array.isArray(this.dockPins) || this.dockPins.length === 0) &&
            this.getAllItems().length > 0
        ) {
            this.dockPins = this.getAllItems()
                .filter((item) => item.type !== 'folder')
                .slice(0, dockLimit)
                .map((item) => item._id);
            const committed = await this._enqueueWrite(() =>
                this._commit({
                    apply: ({ items, dockPins, hasUnresolvedLayout }) => {
                        if (hasUnresolvedLayout) return null;
                        return {
                            items,
                            dockPins: dockPins.length > 0 ? dockPins : this.dockPins
                        };
                    }
                })
            );
            await this._applyCommittedStateToMemory(committed);
        }
        this._reconcileDockPins();
    }
    _initStorageListener() {
        if (this._storageChangeHandler || this._destroyed) return;
        this._storageChangeHandler = (changes, areaName) => {
            this._handleStorageChange(changes, areaName);
        };
        browserServices.storage.addChangeListener(this._storageChangeHandler);
    }
    _handleStorageChange(changes, areaName) {
        if (this._destroyed || areaName !== 'sync') return;
        if (this._isOwnRevision(changes)) return;
        this._handleSettingsChange(changes);
        const changeKeys = Object.keys(changes);
        const itemsStructureChanged = Boolean(changes.quicklinksItems);
        const dockPinsChanged = Boolean(changes.quicklinksDockPins);
        const tagsChanged = Boolean(changes.quicklinksTags);
        this._trackItemDataChange?.(changes);
        const itemDataChanged = changeKeys.some((key) => this._isItemDataChangeKey(key, changes));
        if (!itemsStructureChanged && !dockPinsChanged && !itemDataChanged && !tagsChanged) return;
        this._storageChangeVersion += 1;
        if (tagsChanged) {
            this._tagsChangeVersion += 1;
            this.tags = this._normalizeTagLibrary(changes.quicklinksTags?.newValue);
            this._notify('tagsChanged', this.getTags());
            if (!itemsStructureChanged && !dockPinsChanged && !itemDataChanged) {
                return;
            }
        }
        if (
            !itemsStructureChanged &&
            !itemDataChanged &&
            dockPinsChanged &&
            !this._awaitingChunkSnapshot
        ) {
            this._handleDockPinsOnlyChange(changes);
            return;
        }
        this._reloadDataFromStorage();
    }
    _handleSettingsChange(changes) {
        const keys = QUICKLINKS_SYNC_KEYS;
        const settingsPatch = {};
        if (changes[keys.enabled]) settingsPatch.enabled = changes[keys.enabled].newValue;
        if (changes[keys.style])
            settingsPatch.style = normalizeQuicklinksStyle(changes[keys.style].newValue);
        if (changes[keys.newTab]) settingsPatch.newTab = changes[keys.newTab].newValue;
        if (changes[keys.dockCount])
            settingsPatch.dockCount = clampQuicklinksDockCount(changes[keys.dockCount].newValue);
        if (changes[keys.magnifyScale]) {
            settingsPatch.magnifyScale = clampQuicklinksMagnifyScale(
                changes[keys.magnifyScale].newValue
            );
        }
        if (changes[keys.dockPosition]) {
            settingsPatch.dockPosition = normalizeQuicklinksDockPosition(
                changes[keys.dockPosition].newValue
            );
        }
        if (changes[keys.showBackdrop])
            settingsPatch.showBackdrop = changes[keys.showBackdrop].newValue;
        if (changes[keys.gridColumns])
            settingsPatch.launchpadGridColumns = clampLaunchpadGridColumns(
                changes[keys.gridColumns].newValue
            );
        if (changes[keys.gridRows])
            settingsPatch.launchpadGridRows = clampLaunchpadGridRows(
                changes[keys.gridRows].newValue
            );
        if (Object.keys(settingsPatch).length === 0) return;
        Object.assign(this.settings, settingsPatch);
        if (
            typeof settingsPatch.launchpadGridColumns !== 'undefined' ||
            typeof settingsPatch.launchpadGridRows !== 'undefined'
        ) {
            this._syncPageSizeHint();
        }
        this._notify('settingsChanged', { ...this.settings });
        if (typeof settingsPatch.dockCount !== 'undefined') {
            this._enforceDockLimit();
        }
    }
    _syncPageSizeHint() {
        const cols = clampLaunchpadGridColumns(this.settings?.launchpadGridColumns);
        const rows = clampLaunchpadGridRows(this.settings?.launchpadGridRows);
        if (this.settings) {
            this.settings.launchpadGridColumns = cols;
            this.settings.launchpadGridRows = rows;
        }
        this.setPageSizeHint(cols * rows);
    }
    _enforceDockLimit() {
        this._notify('dockChanged', { dockPins: this.dockPins, reason: 'limit' });
    }
    _handleDockPinsOnlyChange(changes) {
        this._dockPinsChangeVersion += 1;
        this.dockPins = this._dedupeIdsPreserveOrder(
            this._normalizeDockPins(changes.quicklinksDockPins.newValue)
        );
        // A synced Pin can arrive before its entity. Omit it from the view until the
        // entity arrives, but don't write a removal back to sync.
        this._notify('dockChanged', { dockPins: this.dockPins, reason: 'storage' });
    }
    _reloadDataFromStorage() {
        const reload = async () => {
            try {
                if ((await this.loadData()) === false) return;
                this._notify('reordered', {
                    pages: this.pages,
                    dockPins: this.dockPins,
                    source: 'storage'
                });
            } catch (error) {
                console.warn('[Store] Cross-tab reload failed:', error);
            }
        };
        this._reloadQueue = this._reloadQueue.then(reload, reload);
        return this._reloadQueue;
    }
    async loadSettings() {
        try {
            const keys = QUICKLINKS_SYNC_KEYS;
            const data = await syncStorage.get(QUICKLINKS_SYNC_DEFAULTS);
            this.settings = {
                enabled: data[keys.enabled],
                style: normalizeQuicklinksStyle(data[keys.style]),
                newTab: data[keys.newTab],
                dockCount: clampQuicklinksDockCount(data[keys.dockCount]),
                magnifyScale: clampQuicklinksMagnifyScale(data[keys.magnifyScale]),
                dockPosition: normalizeQuicklinksDockPosition(data[keys.dockPosition]),
                showBackdrop: data[keys.showBackdrop],
                launchpadGridColumns: clampLaunchpadGridColumns(data[keys.gridColumns]),
                launchpadGridRows: clampLaunchpadGridRows(data[keys.gridRows])
            };
            this._syncPageSizeHint();
        } catch {}
    }
    async loadData() {
        this._assertNotDestroyed();
        const committedViewVersion = this._committedViewVersion;
        const pinsVersion = this._dockPinsChangeVersion;
        const tagsVersion = this._tagsChangeVersion;
        try {
            const syncData = await syncStorage.get(null);
            if (this._destroyed || committedViewVersion !== this._committedViewVersion) {
                return false;
            }
            let persisted = {
                quicklinksItems: syncData.quicklinksItems,
                quicklinksDockPins: syncData.quicklinksDockPins,
                quicklinksTags: syncData.quicklinksTags
            };
            const hasQuicklinksItemsKey = Object.prototype.hasOwnProperty.call(
                syncData,
                'quicklinksItems'
            );
            const snapshot = this._readChunkSnapshot?.(syncData);
            if (snapshot && !snapshot.complete) {
                // Preserve the last complete layout, entities and pins until this set arrives.
                this._pendingActiveSetId = snapshot.activeSetId;
                this._awaitingChunkSnapshot = true;
                return false;
            }
            if (!hasQuicklinksItemsKey || !Array.isArray(persisted.quicklinksItems)) {
                persisted = await this._enqueueWrite(async () => this._initializeLatestSchema());
            }
            if (this._destroyed) return false;
            const quicklinksItems = Array.isArray(persisted.quicklinksItems)
                ? persisted.quicklinksItems
                : [];
            const itemsMap = snapshot?.itemsById ?? this._readItemsMapFromSync?.(syncData);
            if (itemsMap && hasQuicklinksItemsKey && Array.isArray(syncData.quicklinksItems)) {
                this._hydrateItemsFromMap(quicklinksItems, itemsMap);
                if (snapshot) this._lastLoadedActiveSetId = snapshot.activeSetId;
            } else {
                await this._loadItemsData(quicklinksItems, hasQuicklinksItemsKey ? syncData : null);
            }
            if (pinsVersion === this._dockPinsChangeVersion) {
                this.dockPins = this._dedupeIdsPreserveOrder(
                    this._normalizeDockPins(persisted.quicklinksDockPins)
                );
            }
            this._pendingActiveSetId = null;
            this._awaitingChunkSnapshot = false;
            if (tagsVersion === this._tagsChangeVersion) {
                this.tags = this._normalizeTagLibrary(persisted.quicklinksTags);
            }
            return true;
        } catch (error) {
            console.error('[Store] loadData failed:', error);
            return false;
        }
    }
    getAllItems() {
        if (!Array.isArray(this.pages)) return [];
        return this.pages.flat().filter(Boolean);
    }
    getAllItemsFlat() {
        const topLevel = this.getAllItems();
        const out = [];
        const seen = new Set();
        for (const item of topLevel) {
            if (!item || !item._id || seen.has(item._id)) continue;
            seen.add(item._id);
            out.push(item);
            // Expand folder children inline
            if (item.type === 'folder' && Array.isArray(item.children)) {
                for (const childId of item.children) {
                    if (seen.has(childId)) continue;
                    seen.add(childId);
                    const child = this._itemsCache.get(childId);
                    if (child) out.push(child);
                }
            }
        }
        return out;
    }
    getPageCount(pageSize) {
        if (pageSize !== undefined) {
            return this.getPages(pageSize).length;
        }
        return Array.isArray(this.pages) ? this.pages.length : 0;
    }
    getPage(pageIndex, pageSize) {
        const pages = pageSize !== undefined ? this.getPages(pageSize) : this.pages;
        if (!Array.isArray(pages) || pageIndex < 0 || pageIndex >= pages.length) {
            return [];
        }
        return Array.isArray(pages[pageIndex]) ? pages[pageIndex] : [];
    }
    getItem(id) {
        if (!id) return null;
        if (id === SETTINGS_ITEM_ID) return this._getSettingsItem();
        if (id === PHOTOS_ITEM_ID) return this._getPhotosItem();
        return (
            this._itemsCache.get(id) ?? this.getAllItems().find((item) => item?._id === id) ?? null
        );
    }
    _getSettingsItem() {
        return {
            _id: SETTINGS_ITEM_ID,
            title: t('settings'),
            isSystemItem: true,
            icon: 'assets/icons/setting.jpg',
            url: '', // Dummy URL, handled via click event
            createdAt: 0,
            tags: []
        };
    }
    _getPhotosItem() {
        return {
            _id: PHOTOS_ITEM_ID,
            title: t('photos'),
            isSystemItem: true,
            icon: 'assets/icons/photo.jpg',
            url: '', // Dummy URL, handled via click event
            createdAt: 0,
            tags: []
        };
    }
    _getSystemItem(id) {
        if (id === SETTINGS_ITEM_ID) return this._getSettingsItem();
        if (id === PHOTOS_ITEM_ID) return this._getPhotosItem();
        return {
            _id: String(id),
            title: String(id),
            isSystemItem: true,
            icon: '',
            url: '',
            createdAt: 0,
            tags: []
        };
    }
    async _ensureSystemItemsPersisted() {
        const missing = [];
        for (const sysId of SYSTEM_ITEM_IDS) {
            if (!this._items.includes(sysId)) missing.push(sysId);
        }
        if (missing.length === 0) return;
        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                apply: ({ items, dockPins, tags }) => {
                    const nextItems = Array.isArray(items) ? items.slice() : [];
                    for (const sysId of missing) {
                        if (!nextItems.includes(sysId)) nextItems.unshift(sysId);
                    }
                    return { items: nextItems, dockPins, tags };
                }
            });
        });
        await this._applyCommittedStateToMemory(committed);
    }
    getItemPosition(id) {
        if (!id || !Array.isArray(this.pages)) return null;
        for (let pageIndex = 0; pageIndex < this.pages.length; pageIndex++) {
            const page = this.pages[pageIndex];
            if (!Array.isArray(page)) continue;
            const itemIndex = page.findIndex((item) => item?._id === id);
            if (itemIndex !== -1) {
                return { pageIndex, itemIndex };
            }
        }
        return null;
    }
    getItemEntryIndex(id) {
        if (!id || !Array.isArray(this._items)) return null;
        for (let i = 0; i < this._items.length; i++) {
            if (this._items[i] === id) return i;
        }
        return null;
    }
    captureRestoreSnapshot(ids) {
        this._assertNotDestroyed();
        if (!Array.isArray(ids) || ids.length === 0) return [];
        const out = [];
        for (const id of ids) {
            if (!id || this._isSystemItemId(id)) continue;
            const item = this.getItem(id);
            if (!item) continue;
            out.push({
                item: { ...item },
                itemsIndex: this.getItemEntryIndex(id),
                dockIndex: this.getDockPinIndex(id)
            });
        }
        return out;
    }
    _arraysEqual(a, b) {
        if (a === b) return true;
        if (!Array.isArray(a) || !Array.isArray(b)) return false;
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) return false;
        }
        return true;
    }
    _deepDecodeUrl(url) {
        let decoded = url;
        let prev = '';
        let iterations = 0;
        const maxIterations = 5;
        while (decoded !== prev && iterations < maxIterations) {
            prev = decoded;
            try {
                decoded = decodeURIComponent(decoded);
            } catch {
                break;
            }
            iterations++;
        }
        return decoded;
    }
    isUrlSafe(url) {
        if (!url || typeof url !== 'string') return false;
        const decoded = this._deepDecodeUrl(url);
        const cleaned = decoded.replace(/[\s\p{Cc}\u200b-\u200f\u2028-\u202f]/gu, '').trim();
        if (!cleaned) return false;
        const normalized = cleaned.normalize('NFKC');
        const lower = normalized.toLowerCase();
        for (const protocol of DANGEROUS_PROTOCOLS) {
            if (lower.startsWith(protocol + ':')) {
                return false;
            }
            if (lower.replace(/\s/g, '').startsWith(protocol + ':')) {
                return false;
            }
        }
        try {
            const parsed = new URL(normalized);
            return ALLOWED_URL_PROTOCOLS.has(parsed.protocol);
        } catch {
            return false;
        }
    }
    getSafeUrl(url) {
        if (!url || typeof url !== 'string') return null;
        const trimmed = url.trim();
        return this.isUrlSafe(trimmed) ? trimmed : null;
    }
    async addItem(itemData, pageIndex = null, itemIndex = null) {
        this._assertNotDestroyed();
        const item = {
            _id: itemData._id || this._generateId(),
            title: String(itemData.title || '').slice(0, CONFIG.MAX_TITLE_LENGTH),
            url: String(itemData.url || '').slice(0, CONFIG.MAX_URL_LENGTH),
            icon: String(itemData.icon || '').slice(0, CONFIG.MAX_ICON_LENGTH),
            tags: this._normalizeTags(itemData.tags),
            createdAt: Date.now()
        };
        const iconAppearance = normalizeIconAppearance(itemData.iconAppearance);
        if (iconAppearance) item.iconAppearance = iconAppearance;
        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                itemsToSet: { [item._id]: item },
                apply: ({ items, dockPins, tags }) => {
                    const nextItems = items.filter((entry) => entry !== item._id);
                    let insertPosition = nextItems.length;
                    if (pageIndex !== null) {
                        const pageSize =
                            Number.isFinite(this._pageSizeHint) && this._pageSizeHint > 0
                                ? this._pageSizeHint
                                : CONFIG.DEFAULT_ITEMS_PER_PAGE;
                        const targetPageIndex = Number(pageIndex);
                        const hasTargetIndex =
                            itemIndex !== null && Number.isFinite(Number(itemIndex));
                        const targetItemIndex = hasTargetIndex
                            ? Math.max(0, Number(itemIndex))
                            : null;
                        let currentPage = 0;
                        let posInPage = 0;
                        for (let i = 0; i < nextItems.length; i++) {
                            const entry = nextItems[i];
                            if (entry === CONFIG.PAGE_BREAK) {
                                if (currentPage === targetPageIndex && !hasTargetIndex) {
                                    insertPosition = i;
                                    break;
                                }
                                currentPage++;
                                posInPage = 0;
                                if (currentPage > targetPageIndex && !hasTargetIndex) {
                                    insertPosition = i;
                                    break;
                                }
                                continue;
                            }
                            if (
                                hasTargetIndex &&
                                currentPage === targetPageIndex &&
                                posInPage === targetItemIndex
                            ) {
                                insertPosition = i;
                                break;
                            }
                            if (!hasTargetIndex && currentPage === targetPageIndex) {
                                insertPosition = i + 1;
                            }
                            if (isConcreteStoreEntry(entry, CONFIG.PAGE_BREAK)) {
                                posInPage++;
                            }
                            if (posInPage >= pageSize) {
                                currentPage++;
                                posInPage = 0;
                                if (!hasTargetIndex && currentPage > targetPageIndex) {
                                    break;
                                }
                            }
                        }
                    }
                    nextItems.splice(insertPosition, 0, item._id);
                    const mergedTags = new Set(tags);
                    if (item.tags && Array.isArray(item.tags)) {
                        for (const t of item.tags) {
                            mergedTags.add(t);
                        }
                    }
                    return { items: nextItems, dockPins, tags: Array.from(mergedTags) };
                }
            });
        });
        await this._applyCommittedStateToMemory(committed);
        const pos = this.getItemPosition(item._id) || {
            pageIndex: 0,
            itemIndex: 0
        };
        this._notify('itemAdded', {
            item: this.getItem(item._id) || item,
            pageIndex: pos.pageIndex,
            itemIndex: pos.itemIndex
        });
        return this.getItem(item._id) || item;
    }
    async restoreItemsFromSnapshot(snapshots) {
        this._assertNotDestroyed();
        if (!Array.isArray(snapshots) || snapshots.length === 0) return { restored: 0 };
        const entries = [];
        for (const snapshot of snapshots) {
            const rawItem = snapshot?.item;
            const id = rawItem?._id;
            if (!id || this._isSystemItemId(id)) continue;
            const itemsIndex = snapshot?.itemsIndex;
            const dockIndex = snapshot?.dockIndex;
            entries.push({
                item: rawItem,
                itemsIndex:
                    typeof itemsIndex === 'number' && Number.isFinite(itemsIndex)
                        ? itemsIndex
                        : null,
                dockIndex:
                    typeof dockIndex === 'number' && Number.isFinite(dockIndex) ? dockIndex : null
            });
        }
        if (entries.length === 0) return { restored: 0 };
        const itemsToSet = {};
        for (const entry of entries) {
            const id = String(entry.item._id);
            const restored = {
                ...entry.item,
                _id: id,
                title: String(entry.item.title || '').slice(0, CONFIG.MAX_TITLE_LENGTH),
                url: String(entry.item.url || '').slice(0, CONFIG.MAX_URL_LENGTH),
                icon: String(entry.item.icon || '').slice(0, CONFIG.MAX_ICON_LENGTH),
                tags: this._normalizeTags(entry.item.tags),
                createdAt: Number.isFinite(Number(entry.item.createdAt))
                    ? Number(entry.item.createdAt)
                    : Date.now()
            };
            const iconAppearance = normalizeIconAppearance(entry.item.iconAppearance);
            if (iconAppearance) restored.iconAppearance = iconAppearance;
            else delete restored.iconAppearance;
            itemsToSet[id] = restored;
        }
        const dockBefore = Array.isArray(this.dockPins) ? this.dockPins.join('|') : '';
        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                itemsToSet,
                apply: ({ items, dockPins, tags }) => {
                    let nextItems = Array.isArray(items) ? items.slice() : [];
                    let nextDock = this._normalizeDockPins(dockPins);
                    const byItemsIndex = entries.slice().sort((a, b) => {
                        const ai = a.itemsIndex;
                        const bi = b.itemsIndex;
                        if (typeof ai !== 'number' && typeof bi !== 'number') return 0;
                        if (typeof ai !== 'number') return 1;
                        if (typeof bi !== 'number') return -1;
                        return ai - bi;
                    });
                    for (const entry of byItemsIndex) {
                        const id = String(entry.item._id);
                        nextItems = nextItems.filter((e) => e !== id);
                        const insertAt =
                            typeof entry.itemsIndex === 'number' && entry.itemsIndex >= 0
                                ? Math.min(entry.itemsIndex, nextItems.length)
                                : nextItems.length;
                        nextItems.splice(insertAt, 0, id);
                    }
                    const byDockIndex = entries
                        .filter((e) => typeof e.dockIndex === 'number' && e.dockIndex >= 0)
                        .slice()
                        .sort((a, b) => a.dockIndex - b.dockIndex);
                    for (const entry of byDockIndex) {
                        const id = String(entry.item._id);
                        nextDock = nextDock.filter((x) => x !== id);
                        const insertAt = Math.min(entry.dockIndex, nextDock.length);
                        nextDock.splice(insertAt, 0, id);
                    }
                    const mergedTags = new Set(Array.isArray(tags) ? tags : []);
                    for (const entry of entries) {
                        const item = itemsToSet[String(entry.item._id)];
                        if (item?.tags && Array.isArray(item.tags)) {
                            for (const t of item.tags) mergedTags.add(t);
                        }
                    }
                    return {
                        items: nextItems,
                        dockPins: nextDock,
                        tags: Array.from(mergedTags)
                    };
                }
            });
        });
        await this._applyCommittedStateToMemory(committed);
        const dockAfter = Array.isArray(this.dockPins) ? this.dockPins.join('|') : '';
        if (dockAfter !== dockBefore) {
            this._notify('dockChanged', {
                dockPins: this.dockPins,
                reason: 'restore'
            });
        }
        for (const entry of entries) {
            const id = String(entry.item._id);
            const pos = this.getItemPosition(id) || { pageIndex: 0, itemIndex: 0 };
            this._notify('itemAdded', {
                item: this.getItem(id) || itemsToSet[id],
                pageIndex: pos.pageIndex,
                itemIndex: pos.itemIndex
            });
        }
        return { restored: entries.length };
    }
    async bulkAddItems(pagesData) {
        this._assertNotDestroyed();
        if (!Array.isArray(pagesData) || pagesData.length === 0) {
            return { status: 'success', success: 0, failed: 0, items: [] };
        }
        const allItems = [];
        const itemsToSet = {};
        const pageItemsMap = new Map(); // pageIndex -> [item ids]
        for (const pageData of pagesData) {
            const { items, pageIndex } = pageData;
            if (!Array.isArray(items) || items.length === 0) continue;
            const targetPage = typeof pageIndex === 'number' ? pageIndex : 0;
            if (!pageItemsMap.has(targetPage)) {
                pageItemsMap.set(targetPage, []);
            }
            for (const itemData of items) {
                const item = {
                    _id: this._generateId(),
                    title: String(itemData.title || '').slice(0, CONFIG.MAX_TITLE_LENGTH),
                    url: String(itemData.url || '').slice(0, CONFIG.MAX_URL_LENGTH),
                    icon: String(itemData.icon || '').slice(0, CONFIG.MAX_ICON_LENGTH),
                    createdAt: Date.now()
                };
                const iconAppearance = normalizeIconAppearance(itemData.iconAppearance);
                if (iconAppearance) item.iconAppearance = iconAppearance;
                allItems.push(item);
                itemsToSet[item._id] = item;
                pageItemsMap.get(targetPage).push(item._id);
            }
        }
        if (allItems.length === 0) {
            return { status: 'success', success: 0, failed: 0, items: [] };
        }
        const orderedGroups = Array.from(pageItemsMap.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([, itemIds]) => itemIds)
            .filter((group) => Array.isArray(group) && group.length > 0);
        const applyBulkItems = ({ items, dockPins }) => {
            const nextItems = Array.isArray(items) ? items.slice() : [];
            if (orderedGroups.length === 0) {
                return { items: nextItems, dockPins };
            }
            const hasTrailingBreak =
                nextItems.length > 0 && nextItems[nextItems.length - 1] === CONFIG.PAGE_BREAK;
            if (nextItems.length > 0 && !hasTrailingBreak) {
                nextItems.push(CONFIG.PAGE_BREAK);
            }
            for (let i = 0; i < orderedGroups.length; i++) {
                nextItems.push(...orderedGroups[i]);
                if (i < orderedGroups.length - 1) {
                    if (nextItems[nextItems.length - 1] !== CONFIG.PAGE_BREAK) {
                        nextItems.push(CONFIG.PAGE_BREAK);
                    }
                }
            }
            const normalized = [];
            for (const entry of nextItems) {
                if (entry === CONFIG.PAGE_BREAK) {
                    if (normalized.length === 0) continue;
                    if (normalized[normalized.length - 1] === CONFIG.PAGE_BREAK) continue;
                }
                normalized.push(entry);
            }
            while (
                normalized.length > 0 &&
                normalized[normalized.length - 1] === CONFIG.PAGE_BREAK
            ) {
                normalized.pop();
            }
            return { items: normalized, dockPins };
        };
        const quotaCheck = await this._precheckBulkAddSyncQuota({
            itemsToSet,
            apply: applyBulkItems
        });
        if (!quotaCheck.ok) {
            return {
                status: 'failed',
                success: 0,
                failed: allItems.length,
                items: [],
                errorCode: quotaCheck.errorCode,
                errorMessage: quotaCheck.errorMessage
            };
        }
        try {
            const committed = await this._enqueueWrite(async () => {
                return this._commit({
                    itemsToSet,
                    apply: applyBulkItems
                });
            });
            await this._applyCommittedStateToMemory(committed);
            this._notify('itemsBulkAdded', {
                items: allItems,
                count: allItems.length
            });
            return {
                status: 'success',
                success: allItems.length,
                failed: 0,
                items: allItems
            };
        } catch (error) {
            console.error('[Store] bulkAddItems failed:', error);
            const detail = this._resolveBulkAddError(error);
            return {
                status: 'failed',
                success: 0,
                failed: allItems.length,
                items: [],
                errorCode: detail.errorCode,
                errorMessage: detail.errorMessage
            };
        }
    }
    async updateItem(id, updates) {
        this._assertNotDestroyed();
        if (!this.getItem(id) || this._isSystemItemId(id)) return null;
        let previousItem;
        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                includeItemsMap: true,
                apply: ({ items, dockPins, tags, itemsById }) => {
                    const current = itemsById.get(id);
                    previousItem = this._normalizeItemData(current);
                    if (!previousItem) return { items, dockPins, tags };
                    const mergedTags = new Set(tags);
                    if (updates.tags && Array.isArray(updates.tags)) {
                        for (const t of updates.tags) {
                            mergedTags.add(t);
                        }
                    }
                    return {
                        items,
                        dockPins,
                        tags: Array.from(mergedTags),
                        itemsToSet: { [id]: { ...current, ...updates, _id: id } }
                    };
                }
            });
        });
        await this._applyCommittedStateToMemory(committed);
        if (!previousItem || !this.getItem(id)) return null;
        const position = this.getItemPosition(id);
        this._notify('itemUpdated', {
            previousItem,
            item: this.getItem(id),
            ...(position || { pageIndex: 0, itemIndex: 0 })
        });
        return this.getItem(id);
    }
    async _removeItemsAtomic(itemIds, { reason = 'delete' } = {}) {
        this._assertNotDestroyed();
        const ids = this._dedupeIdsPreserveOrder(
            (Array.isArray(itemIds) ? itemIds : []).filter((id) => id && !this._isSystemItemId(id))
        );
        if (ids.length === 0) {
            return { committed: false, removedIds: [], dockChanged: false };
        }
        const idsSet = new Set(ids);
        const dockBefore = this.dockPins.length;
        // Collect folders that need children pruned (removing a child from a folder)
        const folderUpdates = {};
        for (const id of ids) {
            if (this._isFolderId(id)) continue; // Folder itself being removed
            const parentFolder = this.getFolderForItem(id);
            if (parentFolder && !idsSet.has(parentFolder._id)) {
                if (!folderUpdates[parentFolder._id]) {
                    folderUpdates[parentFolder._id] = {
                        ...parentFolder,
                        children: [...parentFolder.children]
                    };
                }
                folderUpdates[parentFolder._id].children = folderUpdates[
                    parentFolder._id
                ].children.filter((cid) => cid !== id);
            }
        }
        // Folders that become empty should be dissolved
        const foldersToDissolve = [];
        for (const [fid, updated] of Object.entries(folderUpdates)) {
            if (updated.children.length === 0) {
                foldersToDissolve.push(fid);
                idsSet.add(fid);
                delete folderUpdates[fid];
            }
        }
        const itemsToSet = Object.keys(folderUpdates).length > 0 ? folderUpdates : null;
        const allIdsToRemove = Array.from(idsSet);
        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                itemIdsToRemove: allIdsToRemove,
                itemsToSet,
                apply: ({ items, dockPins }) => {
                    const removeSet = new Set(allIdsToRemove);
                    const nextItems = items.filter((entry) => !removeSet.has(entry));
                    const nextDock = this._normalizeDockPins(dockPins).filter(
                        (x) => !removeSet.has(x)
                    );
                    return { items: nextItems, dockPins: nextDock };
                }
            });
        });
        await this._applyCommittedStateToMemory(committed);
        const dockChanged = this.dockPins.length !== dockBefore;
        if (dockChanged) {
            this._notify('dockChanged', { dockPins: this.dockPins, reason });
        }
        return { committed: true, removedIds: allIdsToRemove, dockChanged };
    }
    async deleteItem(id) {
        this._assertNotDestroyed();
        if (!id) return false;
        if (this._isSystemItemId(id)) return false;
        const position = this.getItemPosition(id); // May be null
        const removed = this.getItem(id);
        const wasPinned = this.isPinned(id);
        const existedInPages = Boolean(position);
        if (!removed && !wasPinned && !existedInPages) return false;
        await this._removeItemsAtomic([id], { reason: 'delete' });
        this._notify('itemDeleted', {
            item: removed || { _id: id },
            pageIndex: position?.pageIndex ?? null,
            itemIndex: position?.itemIndex ?? null
        });
        return true;
    }
    async removeItems(itemIds) {
        this._assertNotDestroyed();
        if (!Array.isArray(itemIds) || itemIds.length === 0) {
            return { success: 0, failed: 0, removedItems: [] };
        }
        const validIds = itemIds.filter((id) => id && !this._isSystemItemId(id));
        if (validIds.length === 0) {
            return { success: 0, failed: itemIds.length, removedItems: [] };
        }
        const removedItems = [];
        const idsToRemove = [];
        for (const id of validIds) {
            const item = this.getItem(id);
            if (item) {
                removedItems.push({ ...item });
                idsToRemove.push(id);
            }
        }
        if (idsToRemove.length === 0) {
            return { success: 0, failed: itemIds.length, removedItems: [] };
        }
        try {
            await this._removeItemsAtomic(idsToRemove, { reason: 'bulk-delete' });
            this._notify('itemsBulkDeleted', {
                items: removedItems,
                count: removedItems.length
            });
            return {
                success: removedItems.length,
                failed: itemIds.length - removedItems.length,
                removedItems
            };
        } catch (error) {
            console.error('[Store] removeItems failed:', error);
            return { success: 0, failed: itemIds.length, removedItems: [] };
        }
    }
    addPage() {
        this._assertNotDestroyed();
        if (this._items.length > 0 && this._items[this._items.length - 1] === CONFIG.PAGE_BREAK) {
            return this.pages.length - 1;
        }
        this._items.push(CONFIG.PAGE_BREAK);
        this._rebuildPagesCache();
        const pageIndex = this.pages.length - 1;
        this._notify('pageAdded', { pageIndex });
        return pageIndex;
    }
    async removePage(pageIndex, options = {}) {
        this._assertNotDestroyed();
        const silent = Boolean(options?.silent);
        if (this.pages.length <= 1) return false;
        if (pageIndex < 0 || pageIndex >= this.pages.length) return false;
        const pageCount = this.getPageCount();
        const lastPage = this.getPage(pageCount - 1);
        const wantsTrailingEmpty =
            pageIndex === pageCount - 1 && Array.isArray(lastPage) && lastPage.length === 0;
        const hasTrailingBreakInMemory =
            this._items.length > 0 && this._items[this._items.length - 1] === CONFIG.PAGE_BREAK;
        if (wantsTrailingEmpty && hasTrailingBreakInMemory) {
            this._items.pop();
            this._rebuildPagesCache();
            if (!silent) {
                this._notify('pageRemoved', { pageIndex });
            }
            return true;
        }
        let didRemove = false;
        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                apply: ({ items, dockPins }) => {
                    const base = Array.isArray(items) ? items : [];
                    if (base.length > 0 && base[base.length - 1] === CONFIG.PAGE_BREAK) {
                        const computedPageCount = (() => {
                            const safePageSize =
                                Number.isFinite(this._pageSizeHint) && this._pageSizeHint > 0
                                    ? this._pageSizeHint
                                    : CONFIG.DEFAULT_ITEMS_PER_PAGE;
                            let pages = 1;
                            let posInPage = 0;
                            for (let i = 0; i < base.length; i++) {
                                const entry = base[i];
                                if (entry === CONFIG.PAGE_BREAK) {
                                    pages++;
                                    posInPage = 0;
                                    continue;
                                }
                                if (isConcreteStoreEntry(entry, CONFIG.PAGE_BREAK)) {
                                    posInPage++;
                                }
                                if (posInPage >= safePageSize) {
                                    const nextEntry = base[i + 1];
                                    const hasNextConcrete =
                                        typeof nextEntry !== 'undefined' &&
                                        nextEntry !== CONFIG.PAGE_BREAK;
                                    if (hasNextConcrete) {
                                        pages++;
                                        posInPage = 0;
                                    }
                                }
                            }
                            return pages;
                        })();
                        if (pageIndex === computedPageCount - 1) {
                            didRemove = true;
                            return { items: base.slice(0, -1), dockPins };
                        }
                    }
                    const breakIndex = this._getExplicitBreakIndexBeforePage(
                        base,
                        this._pageSizeHint,
                        pageIndex
                    );
                    if (breakIndex == null) {
                        didRemove = false;
                        return { items: base, dockPins };
                    }
                    const next = base.slice();
                    next.splice(breakIndex, 1);
                    didRemove = true;
                    return { items: next, dockPins };
                }
            });
        });
        if (!didRemove) return false;
        await this._applyCommittedStateToMemory(committed);
        if (!silent) {
            this._notify('pageRemoved', { pageIndex });
        }
        return true;
    }
    _getExplicitBreakIndexBeforePage(items, pageSize, pageIndex) {
        if (!Array.isArray(items)) return null;
        if (!Number.isFinite(pageIndex) || pageIndex <= 0) return null;
        const safePageSize =
            Number.isFinite(pageSize) && pageSize > 0 ? pageSize : CONFIG.DEFAULT_ITEMS_PER_PAGE;
        let currentPage = 0;
        let posInPage = 0;
        for (let i = 0; i < items.length; i++) {
            const entry = items[i];
            if (entry === CONFIG.PAGE_BREAK) {
                currentPage++;
                posInPage = 0;
                if (currentPage === pageIndex) return i;
                continue;
            }
            if (isConcreteStoreEntry(entry, CONFIG.PAGE_BREAK)) {
                posInPage++;
            }
            if (posInPage >= safePageSize) {
                const nextEntry = items[i + 1];
                const hasNextConcrete =
                    typeof nextEntry !== 'undefined' && nextEntry !== CONFIG.PAGE_BREAK;
                if (hasNextConcrete) {
                    currentPage++;
                    posInPage = 0;
                    if (currentPage === pageIndex) return null;
                }
            }
        }
        return null;
    }
    async reorderFromDom(newPages, options = {}) {
        this._assertNotDestroyed();
        const silent = Boolean(options?.silent);
        if (!Array.isArray(newPages)) {
            console.warn('[Store] reorderFromDom: invalid input, expected array');
            return;
        }
        const itemMap = new Map();
        this.getAllItems().forEach((item) => {
            itemMap.set(item._id, item);
        });
        const desiredPagesIds = newPages.map((pageIds) => {
            if (!Array.isArray(pageIds)) return [];
            return pageIds.filter((id) => id && itemMap.has(id));
        });
        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                apply: ({ items: baseItems, dockPins }) => {
                    const currentIds = new Set(baseItems);
                    const desired = this._normalizePagesIds(desiredPagesIds);
                    let lastNonEmptyPageIndex = -1;
                    for (let i = 0; i < desired.length; i++) {
                        if (Array.isArray(desired[i]) && desired[i].length > 0) {
                            lastNonEmptyPageIndex = i;
                        }
                    }
                    if (lastNonEmptyPageIndex < 0) lastNonEmptyPageIndex = 0;
                    const seen = new Set();
                    const desiredWithBreaks = [];
                    for (let i = 0; i <= lastNonEmptyPageIndex; i++) {
                        const page = Array.isArray(desired[i]) ? desired[i] : [];
                        const pageIds = page.filter((id) => currentIds.has(id));
                        if (pageIds.length === 0) continue;
                        for (const id of pageIds) {
                            if (seen.has(id)) continue;
                            seen.add(id);
                            desiredWithBreaks.push(id);
                        }
                        let hasLaterNonEmpty = false;
                        for (let j = i + 1; j <= lastNonEmptyPageIndex; j++) {
                            if (desired[j].some((id) => currentIds.has(id))) {
                                hasLaterNonEmpty = true;
                                break;
                            }
                        }
                        if (hasLaterNonEmpty) {
                            desiredWithBreaks.push(CONFIG.PAGE_BREAK);
                        }
                    }
                    const desiredSet = new Set(
                        desiredWithBreaks.filter((e) => typeof e === 'string')
                    );
                    const extras = baseItems.filter((entry) => {
                        if (entry === CONFIG.PAGE_BREAK) return false;
                        if (typeof entry === 'string') return !desiredSet.has(entry);
                        return false;
                    });
                    const nextItemsRaw = [...desiredWithBreaks, ...extras];
                    const nextItems = [];
                    for (const entry of nextItemsRaw) {
                        if (entry === CONFIG.PAGE_BREAK) {
                            if (nextItems.length === 0) continue;
                            if (nextItems[nextItems.length - 1] === CONFIG.PAGE_BREAK) continue;
                            nextItems.push(entry);
                            continue;
                        }
                        nextItems.push(entry);
                    }
                    while (
                        nextItems.length > 0 &&
                        nextItems[nextItems.length - 1] === CONFIG.PAGE_BREAK
                    ) {
                        nextItems.pop();
                    }
                    return { items: nextItems, dockPins };
                }
            });
        });
        await this._applyCommittedStateToMemory(committed);
        if (!silent) {
            this._notify('reordered', { pages: this.pages });
        }
    }
    search(query, options = {}) {
        if (!query || typeof query !== 'string') return [];
        let q = query.trim();
        if (!q) return [];
        if (q.startsWith('#')) {
            return this.getItemsByTag(q.slice(1));
        }
        q = q.toLowerCase();
        const { limit = 50 } = options;
        // Search all items including folder children; folders match by title only
        const items = this.getAllItemsFlat();
        if (items.length === 0) return [];
        const titleMatches = [];
        const urlMatches = [];
        const tagMatches = [];
        for (const item of items) {
            const title = (item.title || '').toLowerCase();
            if (item.type === 'folder') {
                if (title.includes(q)) titleMatches.push(item);
                continue;
            }
            const url = (item.url || '').toLowerCase();
            const tags = (item.tags || []).join(' ').toLowerCase();
            if (title.includes(q)) {
                titleMatches.push(item);
            } else if (tags.includes(q)) {
                tagMatches.push(item);
            } else if (url.includes(q)) {
                urlMatches.push(item);
            }
        }
        const merged = [...titleMatches, ...tagMatches, ...urlMatches];
        return merged.slice(0, limit);
    }
    _generateId() {
        if (globalThis.crypto?.randomUUID) {
            return `${CONFIG.LINK_PREFIX}${globalThis.crypto.randomUUID()}`;
        }
        const bytes = new Uint8Array(16);
        globalThis.crypto?.getRandomValues?.(bytes);
        let hex = '';
        for (const b of bytes) hex += b.toString(16).padStart(2, '0');
        return `${CONFIG.LINK_PREFIX}${hex || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`;
    }
}

Object.assign(Store.prototype, STORE_DOCK_METHODS, STORE_FOLDER_METHODS, STORE_PERSISTENCE);

export const store = new Store();
